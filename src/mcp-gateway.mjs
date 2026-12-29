// The MCP servers of the sessions, for Codex over HTTP on localhost. Codex starts no stdio servers without a local
// environment; and here a server that went away comes back without Codex noticing.
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { openServers } from '@flinbein/pappai-agent-kit/mcp';
import { ImageServer } from './image-server.mjs';

// An image is given up after 300 seconds; its error should arrive first.
const TOOL_SEC = 3600, IMAGE_SEC = 330;
const BODY_LIMIT = 64 * 1024 * 1024;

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
    // The name is kept free also while the tool is off; a session may be older than it.
    let images = 'images';
    for (let n = 2; ['pappai', ...Object.values(names)].includes(images); n++) images = `images_${n}`;
    const opened = openServers({lease, mcpLease, mcp, pappai, names, reserved: [images], connect: this.#connect, log: this.#log}), {servers} = opened;
    if (draw) servers.push({name: images, timeoutSec: IMAGE_SEC, upstream: new ImageServer(draw)});
    this.#links.set(key, {token, servers});
    const link = {
      bind: opened.bind,
      get names() { return opened.names; },
      // Tool calls may take long; the turn as a whole can be interrupted.
      config: () => Object.fromEntries(servers.map(s => [s.name, {url: base + s.name, http_headers: {Authorization: `Bearer ${token}`}, default_tools_approval_mode: 'approve', startup_timeout_sec: 30, tool_timeout_sec: s.timeoutSec ?? TOOL_SEC}])),
      probe: opened.probe,
      close: () => { this.#links.delete(key); opened.close(); },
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
