// The one `codex app-server` of the APP. It holds the sign-in, the sessions and the turns; nothing runs on this side:
// without a local environment it executes no command and reads no file for a session.
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { readLines } from '@flinbein/pappai-agent-kit/lines';
import { MethodError } from '@flinbein/pappai-agent-kit/runtime';

const CONFIG = ['approval_policy="never"', 'cli_auth_credentials_store="file"', 'check_for_update_on_startup=false', 'analytics.enabled=false',
  'skills.bundled.enabled=false', 'features.image_generation=false',
  // The model picks a skill by its description.
  'features.omit_skill_descriptions=false',
  // The connectors and plugins of the ChatGPT account belong to its owner, not to the callers of this APP.
  'features.apps=false', 'features.plugins=false', 'features.remote_plugin=false', 'features.tool_suggest=false', 'features.hooks=false',
  // Goals start turns on their own, and sub-agents are sessions that nobody could see or delete.
  'features.goals=false', 'features.multi_agent=false'];

/** The program itself, without the script of the npm package around it: it is also shown to the sandbox of a session. */
export function codexBinary() {
  const {platform, arch} = process;
  const triple = {'linux-x64': 'x86_64-unknown-linux-musl', 'linux-arm64': 'aarch64-unknown-linux-musl', 'darwin-arm64': 'aarch64-apple-darwin', 'darwin-x64': 'x86_64-apple-darwin', 'win32-x64': 'x86_64-pc-windows-msvc'}[`${platform}-${arch}`];
  const codex = createRequire(import.meta.url).resolve('@openai/codex/package.json');
  const root = dirname(createRequire(codex).resolve(`@openai/codex-${platform}-${arch}/package.json`));
  const file = join(root, 'vendor', triple, 'bin', platform === 'win32' ? 'codex.exe' : 'codex');
  if (!existsSync(file)) throw new Error(`Codex has no program for ${platform}-${arch}`);
  return file;
}

const secrets = new Map();
/** One character as it stands in a text, or as JSON may write it, also in a JSON inside of a string. */
const written = c => {
  const code = c.charCodeAt(0).toString(16).padStart(4, '0').replace(/[a-f]/g, x => `[${x}${x.toUpperCase()}]`), plain = c.replace(/[^\w]/g, '\\$&');
  return `(?:${c === '\\' ? '\\\\+' : /["/]/.test(c) ? `\\\\*${plain}` : plain}|\\\\+u${code})`;
};
/** A key that redact() cannot know by its form. A very short one would tear ordinary words. */
export const hide = secret => { if (secret.length >= 8 && !secrets.has(secret)) secrets.set(secret, new RegExp([...secret].map(written).join(''), 'g')); };
const mask = text => { for (const s of secrets.values()) text = text.replace(s, '***'); return text; };
/** Tokens in the text of an error, whatever wrote it. */
export const redact = text => mask(String(text)).replace(/\b(sk-[\w-]{8,}|eyJ[\w-]+\.[\w.-]+)/g, '***').replace(/(Bearer\s+)\S+/gi, '$1***');

/** Emits the notifications of the server by their method (`error` as `turn/error`: an emitter throws an `error` that nobody hears), each also as `notification` (method, params), `lost` when it went away and `back` when a new one is ready. */
export class AppServer extends EventEmitter {
  #child = null; #pending = new Map(); #id = 0; #stopped = false; #attempt = 0; #timer; #ready; #changing = false; #home; #command; #delays; #log; #launch;

  /** launch: more flags and variables, asked at every start. A secret belongs into a variable: everybody can read the arguments of a process. */
  constructor({home, command = codexBinary(), delays = [250, 1000, 5000], launch = () => ({}), log = m => console.error(m)}) {
    super();
    this.setMaxListeners(0);
    this.#home = join(home, 'codex');
    this.#command = command; this.#delays = delays; this.#log = log; this.#launch = launch;
    this.version = null;
    // The working directory of every thread on this side: Codex would read .codex of any other.
    this.emptyDir = join(home, 'empty');
    for (const dir of [this.#home, this.emptyDir]) mkdirSync(dir, {recursive: true, mode: 0o700});
    this.#start();
  }

  /** Settles when the current server can take requests. */
  get ready() { return this.#ready.promise; }
  get pid() { return this.#child?.pid; }

  #start() {
    if (!this.#ready || this.#ready.settled) { this.#ready = Promise.withResolvers(); this.#ready.promise.catch(() => {}); }
    const ready = this.#ready;
    const {flags = [], env = {}} = this.#launch();
    const child = this.#child = spawn(this.#command, ['app-server', ...[...CONFIG, ...flags].flatMap(c => ['-c', c])],
      {cwd: this.emptyDir, env: {...process.env, ...env, HOME: this.#home, CODEX_HOME: this.#home, CODEX_EXEC_SERVER_URL: 'none'}, stdio: ['pipe', 'pipe', 'pipe']});
    let ended = false;
    const end = reason => {
      if (ended) return;
      ended = true;
      const error = this.#stopped ? new MethodError('agent.provider_stopped', 'The APP is stopping') : new MethodError('agent.provider_restarted', 'Codex restarted; try again');
      for (const p of this.#pending.values()) p.reject(error);
      this.#pending.clear();
      this.#child = null;
      if (this.#stopped) { ready.reject(error); return; }
      if (ready.settled) { this.#ready = Promise.withResolvers(); this.#ready.promise.catch(() => {}); }
      if (this.#changing) { this.#attempt++; this.emit('lost'); return; }
      const delay = this.#delays[Math.min(this.#attempt++, this.#delays.length - 1)];
      this.#log(`codex app-server ended (${reason}); next start in ${delay} ms`);
      this.emit('lost');
      this.#timer = setTimeout(() => this.#start(), delay);
    };
    child.on('error', e => end(e.code));
    child.on('close', (code, signal) => end(signal ?? code));
    child.stdin.on('error', () => {});
    child.stderr.on('data', () => {});
    readLines(child.stdout, line => { if (this.#child === child) this.receive(line); });
    this.#send('initialize', {clientInfo: {name: 'pappai', title: 'pappai', version: '1'}, capabilities: {experimentalApi: true}}, 30_000).then(({userAgent}) => {
      this.version = /\/(\d+\.\d+\.\d+\S*)/.exec(userAgent)?.[1] ?? null;
      child.stdin.write('{"method":"initialized"}\n');
      const again = this.#attempt > 0;
      setTimeout(() => { if (this.#child === child) this.#attempt = 0; }, 10_000).unref();
      ready.settled = true;
      ready.resolve();
      if (again) this.emit('back');
    }, e => { this.#log(`codex app-server did not start: ${redact(e.message)}`); child.kill('SIGKILL'); });
  }

  /** One line of the server. */
  receive(line) {
    let m;
    // A provider may repeat the key in its errors, and those go into windows and the history.
    try { m = JSON.parse(mask(line)); } catch { return; }
    if (m.method !== undefined && m.id !== undefined) { void this.#asked(m); return; }
    if (m.method !== undefined) { this.emit(m.method === 'error' ? 'turn/error' : m.method, m.params); this.emit('notification', m.method, m.params); return; }
    const p = this.#pending.get(m.id);
    if (!p) return;
    this.#pending.delete(m.id);
    // Codex has no code of its own for it.
    if (m.error) p.reject(new MethodError(/^Input exceeds the maximum length/.test(m.error.message) ? 'agent.input_too_large' : 'agent.provider_error', redact(m.error.message))); else p.resolve(m.result);
  }

  /** Answers for the requests of the server by method, such as item/tool/call. */
  handlers = new Map();
  async #asked({id, method, params}) {
    const handler = this.handlers.get(method);
    if (!handler) { this.answer({id, error: {code: -32601, message: 'Nobody can answer now. Ask in your reply and end the turn.'}}); return; }
    try { this.answer({id, result: await handler(params)}); } catch (e) { this.answer({id, error: {code: -32000, message: redact(e.message)}}); }
  }
  answer(message) { this.#child?.stdin.write(JSON.stringify(message) + '\n'); }

  #send(method, params, timeoutMs) {
    return new Promise((resolve, reject) => {
      const id = ++this.#id;
      const timer = setTimeout(() => { if (this.#pending.delete(id)) reject(new MethodError('agent.provider_timeout', `Codex did not answer ${method} in time`)); }, timeoutMs);
      const done = fn => value => { clearTimeout(timer); fn(value); };
      this.#pending.set(id, {resolve: done(resolve), reject: done(reject)});
      this.#child.stdin.write(JSON.stringify({id, method, params}) + '\n');
    });
  }

  /** One request. While the server restarts it waits for the new one. */
  async rpc(method, params = {}, {timeoutMs = 30_000} = {}) {
    if (this.#stopped) throw new MethodError('agent.provider_stopped', 'The APP is stopping');
    if (!this.#ready.settled) {
      let timer;
      const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new MethodError('agent.provider_timeout', 'Codex does not start')), Math.max(timeoutMs, 1)); });
      try { await Promise.race([this.ready, late]); } finally { clearTimeout(timer); }
    }
    if (!this.#child) return this.rpc(method, params, {timeoutMs});
    return this.#send(method, params, timeoutMs);
  }

  /** Ends the server, lets `between` work without it and starts another one, also when that fails. */
  async restart(between) {
    const stopping = () => { if (this.#stopped) throw new MethodError('agent.provider_stopped', 'The APP is stopping'); };
    // A server that has stopped was ready once, and there will be no other child.
    do { stopping(); await this.ready; } while (!this.#child);
    stopping();
    this.#changing = true;
    try { await this.#end(this.#child); await between(); } finally {
      this.#changing = false;
      if (!this.#stopped) this.#start();
    }
  }

  async stop() {
    this.#stopped = true;
    clearTimeout(this.#timer);
    if (!this.#child) { this.#ready.reject(new MethodError('agent.provider_stopped', 'The APP is stopping')); return; }
    await this.#end(this.#child);
  }
  async #end(child) {
    const closed = new Promise(r => child.once('close', r));
    child.stdin.end();
    const kill = setTimeout(() => child.kill('SIGKILL'), 3000);
    await closed;
    clearTimeout(kill);
  }
}
