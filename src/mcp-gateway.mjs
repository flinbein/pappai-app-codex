// The MCP servers of the sessions, for Codex over HTTP on localhost. Codex starts no stdio servers without a local
// environment; and here a server that went away comes back without Codex noticing.
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { PassThrough } from 'node:stream';
import { createBridge, spawnMcp } from '@flinbein/pappai-agent-kit/bridge';
import { readLines } from '@flinbein/pappai-agent-kit/lines';
import { ImageServer } from './image-server.mjs';

const PAPPAI_TOOLS = ['me', 'discover', 'help', 'call', 'stream_open', 'stream_read', 'stream_write', 'stream_resize', 'stream_close_input', 'stream_cancel', 'send_file', 'request_file'].map(n => `pappai_${n}`).join();
// An image is given up after 300 seconds; its error should arrive first.
const TOOL_SEC = 3600, IMAGE_SEC = 330;
const PROBE_MS = 10_000, BODY_LIMIT = 64 * 1024 * 1024;
const INITIALIZE = {protocolVersion: '2025-06-18', capabilities: {}, clientInfo: {name: 'pappai', version: '1'}};

/** The arguments of `pappai` for one server: {node, tools?} is an MCP connection, {pappai: true} the tools of pappai.
 *  Without mcpLease the connections are this APP's own. */
export function serverCommands({lease, mcpLease}, server, session) {
  return server.node ? [...(mcpLease ? ['--as', mcpLease] : []), 'call', server.node, 'mcp.use', JSON.stringify(server.tools ? {tools: server.tools} : {}), '--stdin', '--stdout']
    : ['--as', lease, '--tag', `session=${session}`, 'mcp', '--tools', PAPPAI_TOOLS];
}
const hint = (node, {code, message}) => code === 'pappai.permission_denied' ? `Give this APP the permission ${JSON.stringify({node, methods: 'mcp.use'})}` : message ?? code;
const slug = text => String(text).toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 32);

export class McpGateway {
  #connect; #links = new Map(); #http; #listening; #log;
  constructor({connect, log = () => {}} = {}) {
    this.#connect = connect; this.#log = log;
    this.#http = createServer((req, res) => { this.#serve(req, res).catch(() => { if (!res.headersSent) res.writeHead(400); res.end(); }); });
    this.#http.requestTimeout = 0;
    this.#listening = new Promise((resolve, reject) => { this.#http.once('error', reject); this.#http.listen(0, '127.0.0.1', resolve); });
  }

  async #serve(req, res) {
    const [, key, name] = req.url.split('/');
    const link = this.#links.get(key);
    const given = Buffer.from(req.headers.authorization ?? ''), expected = Buffer.from(`Bearer ${link?.token}`);
    const server = link && given.length === expected.length && timingSafeEqual(given, expected) ? link.servers.find(s => s.name === name) : null;
    if (!server) { res.writeHead(401).end(); return; }
    if (req.method !== 'POST') { res.writeHead(405, {allow: 'POST'}).end(); return; }
    const parts = [];
    let size = 0;
    for await (const p of req) { if ((size += p.length) > BODY_LIMIT) { res.writeHead(413).end(); return; } parts.push(p); }
    const m = JSON.parse(Buffer.concat(parts).toString());
    if (m.id === undefined || m.method === undefined) { res.writeHead(202).end(); return; }
    const gone = new AbortController();
    res.on('close', () => gone.abort());
    const answer = await server.upstream.request(m.method, m.params, gone.signal);
    if (!res.destroyed) res.writeHead(200, {'content-type': 'application/json'}).end(JSON.stringify({jsonrpc: '2.0', id: m.id, ...answer}));
  }

  /**
   * @param {{lease: string, mcpLease: string | null, mcp: {node: string, tools?: object}[], pappai: boolean, draw?: ((args: object, signal: AbortSignal) => Promise<object>) | null, names?: Record<string, string>}} options
   *   draw: what the image tool does; without it there is no such tool
   *   names: the names that the servers of this session had before, by node
   */
  async open({lease, mcpLease, mcp, pappai, draw = null, names = {}}) {
    await this.#listening;
    const key = randomUUID(), token = randomBytes(32).toString('hex'), base = `http://127.0.0.1:${this.#http.address().port}/${key}/`;
    const session = Promise.withResolvers();
    const connect = this.#connect ?? ((server, id) => spawnMcp('pappai', serverCommands({lease, mcpLease}, server, id)));
    const taken = new Set(['pappai', ...Object.values(names)]);
    // The name is kept free also while the tool is off; a session may be older than it.
    let images = 'images';
    for (let n = 2; taken.has(images); n++) images = `images_${n}`;
    taken.add(images);
    const servers = mcp.map((server, i) => ({...server, name: names[server.node] ?? `mcp_${i + 1}`, upstream: new Upstream(async () => connect(server), this.#log)}));
    if (pappai) servers.push({name: 'pappai', upstream: new Upstream(async () => connect({pappai: true}, await session.promise), this.#log)});
    if (draw) servers.push({name: images, timeoutSec: IMAGE_SEC, upstream: new ImageServer(draw)});
    this.#links.set(key, {token, servers});
    const link = {
      bind: id => session.resolve(id),
      get names() { return Object.fromEntries(servers.filter(s => s.node).map(s => [s.node, s.name])); },
      // Tool calls may take long; the turn as a whole can be interrupted.
      config: () => Object.fromEntries(servers.map(s => [s.name, {url: base + s.name, http_headers: {Authorization: `Bearer ${token}`}, default_tools_approval_mode: 'approve', startup_timeout_sec: 30, tool_timeout_sec: s.timeoutSec ?? TOOL_SEC}])),
      /** Connects every MCP connection once and names it after its server. */
      probe: () => Promise.all(servers.filter(s => s.node).map(async server => {
        const {result, error} = await server.upstream.probe(PROBE_MS);
        if (error) return {node: server.node, ok: false, error: {code: error.code, hint: hint(server.node, error)}};
        if (!names[server.node]) {
          const base = slug(result.serverInfo?.name) || server.name;
          let name = base;
          for (let n = 2; taken.has(name); n++) name = `${base}_${n}`;
          taken.add(name);
          server.name = name;
        }
        return {node: server.node, ok: true};
      })),
      close: () => { this.#links.delete(key); for (const s of servers) s.upstream.close(); },
    };
    return link;
  }

  async stop() {
    for (const {servers} of this.#links.values()) for (const s of servers) s.upstream.close();
    this.#links.clear();
    this.#http.closeAllConnections();
    await new Promise(r => this.#http.close(r));
  }
}

// One MCP server behind a bridge. The handshake with it happens once; Codex gets the remembered answer.
class Upstream {
  #connect; #log; #input = null; #waiting = new Map(); #id = 0; #hello = null; #closed = false; #failed = [];
  constructor(connect, log) { this.#connect = connect; this.#log = log; }

  #open() {
    if (this.#input) return;
    const input = this.#input = new PassThrough(), output = new PassThrough();
    readLines(output, line => {
      const m = JSON.parse(line);
      if (m.method !== undefined) {
        // Questions of the server to the user; everything else is only news.
        if (m.id !== undefined) input.write(JSON.stringify({jsonrpc: '2.0', id: m.id, error: {code: -32601, message: 'Not supported'}}) + '\n');
        return;
      }
      const w = this.#waiting.get(m.id);
      this.#waiting.delete(m.id);
      w?.(m.error ? {error: m.error} : {result: m.result});
    });
    const connect = () => {
      // The bridge wants the streams at once, the program may have to wait for the ID of the session.
      const stdin = new PassThrough(), stdout = new PassThrough();
      let child, killed = false;
      const closed = this.#connect().then(start => {
        if (killed) return {};
        child = start();
        stdin.pipe(child.stdin); child.stdin.on('error', () => {});
        child.stdout.pipe(stdout);
        return child.closed;
      }).then(result => { if (result.error) for (const f of this.#failed.splice(0)) f({error: result.error}); return result; });
      return {stdin, stdout, closed, kill: () => { killed = true; child?.kill(); }};
    };
    createBridge({input, output, connect, log: this.#log}).then(() => {
      if (this.#input !== input) return;
      // A final refusal ended the bridge. The next request tries again: the permission may have been given.
      this.#input = null; this.#hello = null;
      for (const w of this.#waiting.values()) w({error: {code: -32000, message: 'The MCP connection is not available'}});
      this.#waiting.clear();
    });
  }

  #ask(method, params, signal) {
    this.#open();
    const id = ++this.#id, input = this.#input;
    return new Promise(resolve => {
      this.#waiting.set(id, resolve);
      signal?.addEventListener('abort', () => { if (this.#waiting.delete(id)) { input.write(JSON.stringify({jsonrpc: '2.0', method: 'notifications/cancelled', params: {requestId: id}}) + '\n'); resolve({error: {code: -32800, message: 'Cancelled'}}); } }, {once: true});
      input.write(JSON.stringify({jsonrpc: '2.0', id, method, ...(params !== undefined ? {params} : {})}) + '\n');
    });
  }
  #greet() {
    return this.#hello ??= this.#ask('initialize', INITIALIZE).then(a => {
      if (a.error) this.#hello = null; else this.#input?.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
      return a;
    });
  }
  async request(method, params, signal) {
    if (this.#closed) return {error: {code: -32000, message: 'The session is closed'}};
    const hello = await this.#greet();
    return method === 'initialize' || hello.error ? hello : this.#ask(method, params, signal);
  }
  /** The handshake, or the first failure to connect: the bridge itself would go on trying. */
  async probe(timeoutMs) {
    let timer;
    const failed = new Promise(r => { this.#failed.push(r); timer = setTimeout(() => r({error: {code: 'mcp_unavailable', message: 'No answer in time'}}), timeoutMs); });
    const answer = await Promise.race([failed, this.#greet().then(async a => a.error ? Promise.race([failed, new Promise(r => setTimeout(r, 50, {error: {code: 'mcp_unavailable', message: a.error.message}}))]) : a)]);
    clearTimeout(timer);
    return answer;
  }
  close() { this.#closed = true; this.#input?.end(); this.#input = null; for (const w of this.#waiting.values()) w({error: {code: -32000, message: 'The session is closed'}}); this.#waiting.clear(); }
}
