// The working environment of a session: `codex exec-server` in the sandbox of the lease. Codex wants a web socket, the
// process speaks on stdio, and this bridge stands between them. The address of a session never changes: a thread whose
// address is dead hangs, while Codex comes back to the same address by itself.
import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { dirname } from 'node:path';
import { WebSocketServer } from 'ws';
import { readLines } from '@flinbein/pappai-agent-kit/lines';
import { MethodError } from '@flinbein/pappai-agent-kit/runtime';
import { codexBinary } from './server.mjs';

export function launchInLease({lease, session, binary = codexBinary()}) {
  return {command: 'pappai', args: ['--as', lease, '--tag', `session=${session}`, 'run', '--rpc', '--forward-holder', `${dirname(binary)}:/run/codex:ro`, '/run/codex/codex', 'exec-server', '--listen', 'stdio']};
}

export class ExecBridge {
  #server; #launch; #idleMs; #log; #links = new Map(); #http; #listening; #generation = 0;

  constructor(server, {launch = launchInLease, idleMs = 10 * 60_000, log = m => console.error(m)} = {}) {
    this.#server = server; this.#launch = launch; this.#idleMs = idleMs; this.#log = log;
    server.on('lost', () => { this.#generation++; });
    const sockets = new WebSocketServer({noServer: true, maxPayload: 256 * 1024 * 1024, perMessageDeflate: false});
    this.#http = createServer((_, res) => res.writeHead(404).end());
    this.#http.on('upgrade', (req, socket, head) => {
      // Codex may break the connection before the answer, and an error that nobody hears ends the process.
      socket.on('error', () => {});
      const link = this.#links.get(req.url.slice(1));
      if (!link || req.headers.authorization !== `Bearer ${link.token}`) { socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n'); return; }
      sockets.handleUpgrade(req, socket, head, ws => link.connected(ws));
    });
    this.#listening = new Promise((resolve, reject) => { this.#http.once('error', reject); this.#http.listen(0, '127.0.0.1', resolve); });
  }

  /**
   * Prepares the environment of a session before its thread exists; bind(session) names it. A thread remembers the key of
   * its environment, so a session that is loaded again gives the key that it had.
   * @returns {Promise<{selection: {environmentId: string, cwd: string}, url: string, bind(session: string): void, ensure(): Promise<void>, busy(on: boolean): void, close(): void}>}
   */
  async open({lease, cwd, key = randomUUID()}) {
    await this.#listening;
    const token = randomBytes(32).toString('hex'), url = `ws://127.0.0.1:${this.#http.address().port}/${key}`;
    const link = new Link({key, token, lease, launch: this.#launch, idleMs: this.#idleMs, log: this.#log});
    this.#links.set(key, link);
    let known = -1;
    const register = async () => {
      if (known === this.#generation) return;
      const generation = this.#generation;
      await this.#server.rpc('environment/add', {environmentId: key, execServerUrl: url, authBearerToken: token});
      known = generation;
    };
    await register();
    return {
      selection: {environmentId: key, cwd}, url,
      bind: session => link.bind(session),
      // Called before every turn: a turn that starts without an environment waits for it in silence.
      ensure: async () => {
        // Codex comes back to a lost process once. The new one does not know it, and then Codex gives up for good.
        if (link.lost) known = -1;
        for (let tries = 1; ; tries++) {
          await register();
          await link.wake();
          // The process has answered, but Codex may not have read it yet. This call waits for that.
          try { await this.#server.rpc('environment/info', {environmentId: key}); return; } catch (e) {
            if (e.code !== 'agent.provider_error') throw e;
            if (tries === 5) throw new MethodError('agent.environment_failed', `The sandbox of the session does not answer: ${e.message}`);
            // The process has just died, and nobody here has noticed yet.
            await new Promise(r => setTimeout(r, 100));
            known = -1;
          }
        }
      },
      busy: on => link.busy(on),
      close: () => { this.#links.delete(key); link.close(); },
    };
  }

  async stop() {
    for (const link of this.#links.values()) link.close();
    this.#links.clear();
    this.#http.closeAllConnections();
    await new Promise(r => this.#http.close(r));
  }
}

class Link {
  #o; #session = Promise.withResolvers(); #ws = null; #child = null; #early = []; #asleep = false; #closed = false; #busy = false; #timer; #waiting = []; #ready = false; #lost = false;
  constructor(options) { this.#o = options; this.token = options.token; }

  /** There was a connection, and there is none now. */
  get lost() { return this.#lost && !this.#ws; }
  bind(session) { this.#session.resolve(session); this.#touch(); }
  busy(on) { this.#busy = on; this.#touch(); }

  connected(ws) {
    this.#ws?.terminate();
    this.#stopChild();
    this.#ws = ws;
    this.#early = [];
    ws.on('message', data => {
      const line = data.toString();
      if (this.#ws !== ws) return;
      if (this.#child) this.#child.stdin.write(line + '\n'); else this.#early.push(line);
    });
    ws.on('close', () => { if (this.#ws === ws) { this.#ws = null; this.#lost = true; this.#stopChild(); } });
    ws.on('error', () => {});
    // While the session sleeps the connection waits here, so that waking up needs no new one.
    if (!this.#asleep) void this.#start(ws);
  }

  async #start(ws) {
    const session = await this.#session.promise;
    if (this.#ws !== ws || this.#child || this.#closed) return;
    const {command, args, env} = this.#o.launch({lease: this.#o.lease, session});
    const child = this.#child = spawn(command, args, {stdio: ['pipe', 'pipe', 'pipe'], ...(env ? {env} : {})});
    this.#ready = false;
    let errors = '';
    child.stderr.on('data', d => { errors = (errors + d).slice(-4096); });
    child.stdin.on('error', () => {});
    readLines(child.stdout, line => { if (this.#child === child) { this.#ready = true; ws.send(line); this.#settle(null); } });
    const ended = reason => {
      if (this.#child !== child) return;
      this.#child = null;
      const last = errors.trim().split('\n').at(-1);
      let code;
      try { code = JSON.parse(last).code; } catch { /* plain text */ }
      this.#o.log(`the environment of session ${session} ended: ${code ?? reason}`);
      this.#settle(new MethodError('agent.environment_failed', `The sandbox of the session did not start: ${code ?? last ?? reason}`, code ? {code} : undefined));
      ws.terminate();
    };
    child.on('error', e => ended(e.code));
    child.on('close', (code, signal) => ended(signal ?? code));
    for (const line of this.#early.splice(0)) child.stdin.write(line + '\n');
    this.#touch();
  }
  #settle(error) { for (const w of this.#waiting.splice(0)) if (error) w.reject(error); else w.resolve(); }

  /** Resolves when the process answers; Codex reconnects by itself, within a few seconds at most. */
  wake(timeoutMs = 20_000) {
    this.#asleep = false;
    this.#touch();
    // A process that has said nothing yet may be about to fail, and Codex would run the turn without it.
    if (this.#child && this.#ws && this.#ready) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.#settle(new MethodError('agent.environment_failed', 'The sandbox of the session does not answer')), timeoutMs);
      const done = fn => v => { clearTimeout(timer); fn(v); };
      this.#waiting.push({resolve: done(resolve), reject: done(reject)});
      if (this.#ws) void this.#start(this.#ws);
    });
  }

  #touch() {
    clearTimeout(this.#timer);
    if (this.#busy || this.#closed) return;
    this.#timer = setTimeout(() => { this.#asleep = true; this.#stopChild(); this.#ws?.terminate(); }, this.#o.idleMs);
    this.#timer.unref();
  }
  #stopChild() {
    const child = this.#child;
    this.#child = null;
    if (!child) return;
    child.stdin.end();
    child.kill('SIGTERM');
  }
  close() {
    this.#closed = true;
    clearTimeout(this.#timer);
    this.#settle(new MethodError('agent.environment_failed', 'The session is closed'));
    this.#stopChild();
    this.#ws?.terminate();
  }
}
