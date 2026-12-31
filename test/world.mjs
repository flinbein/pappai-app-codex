// Sessions of the real Codex on a stand-in for the model.
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnMcp } from '@flinbein/pappai-agent-kit/bridge';
import { MethodError } from '@flinbein/pappai-agent-kit/runtime';
import { SessionIndex } from '@flinbein/pappai-agent-kit/sessions';
import { ExecBridge } from '../src/exec-bridge.mjs';
import { McpGateway } from '../src/mcp-gateway.mjs';
import { codexBinary } from '../src/server.mjs';
import { Sessions } from '../src/sessions.mjs';
import { codexHome, fakeProvider, startServer } from './helpers.mjs';

const FAKE = fileURLToPath(new URL('fake-mcp.mjs', import.meta.url));
export const ACCESS = {mcpLease: null, mcp: [], pappai: false};
export const sleep = ms => new Promise(r => setTimeout(r, ms));
export const until = async test => { while (!test()) await sleep(5); };

/** Answers `hold` when the test lets it, `run CMD` with a command, everything else with `re:`. */
export async function world(t, {limits = {}, answer, failures = {}, ...options} = {}) {
  const held = [];
  const provider = await fakeProvider(t, async (body, last) => {
    const own = await answer?.(body, last);
    if (own) return own;
    if (last.includes('_output')) return {text: 'ran'};
    const text = JSON.parse(last).content?.at(-1).text ?? '';
    if (text.startsWith('hold')) return new Promise(r => held.push(() => r({text: `re:${text}`})));
    if (text.startsWith('run ')) return {call: {name: 'exec_command', args: {cmd: text.slice(4), yield_time_ms: 5000}}};
    if (text.startsWith('fail')) return {status: 400, message: 'bad thing'};
    if (text.startsWith('long')) return {status: 400, message: 'x', code: 'context_length_exceeded'};
    if (text.startsWith('401')) return {status: 401, message: 'no'};
    return {text: `re:${text}`};
  });
  const home = codexHome(provider), server = await startServer(t, {provider, home});
  const index = new SessionIndex(join(home, 'sessions.sqlite'));
  const exec = new ExecBridge(server, {log: () => {}, launch: s => ({command: codexBinary(), args: ['exec-server', '--listen', 'stdio'], env: {PATH: process.env.PATH, HOME: '/tmp', SESSION: s.session, LEASE: s.lease}})});
  const gateway = new McpGateway({connect: s => spawnMcp(process.execPath, [FAKE, s.node ?? 'pappai', ...(failures[s.node] ? [failures[s.node]] : [])])});
  const events = [], leases = {}, expired = [];
  const sessions = new Sessions({server, index, exec, gateway, limits: () => ({maxSessionSize: 1e9, maxActiveTurns: 4, ...limits}),
    publish: ({owner, lessor}, name, data) => events.push({owner, ...(lessor ? {lessor} : {}), name, ...data}),
    readLease: async lease => { if (leases[lease] === 'gone') throw new MethodError('lease_revoked', 'gone'); if (leases[lease]) throw new MethodError('lease_suspended', 'suspended'); },
    onExpired: () => expired.push(1), log: () => {}, ...options});
  t.after(async () => { await sessions.stop(); await Promise.all([exec.stop(), gateway.stop()]); index.close(); });
  const create = async (fields = {}) => (await sessions.create({lease: 'L', settings: {}, access: ACCESS, ...fields})).session;
  const send = (session, input, rest = {}) => sessions.send(index.get(session), {input, access: ACCESS, ...rest});
  const run = (session, input, rest = {}) => sessions.run(index.get(session), {input, access: ACCESS, ...rest});
  const holding = async (n = 1) => { while (held.length < n) await sleep(5); };
  const named = (name, session) => events.filter(e => e.name === name && (!session || e.session === session));
  return {provider, home, server, index, sessions, events, named, leases, expired, held, holding, create, send, run, files: () => existsSync(join(home, 'codex', 'sessions')) ? readdirSync(join(home, 'codex', 'sessions'), {recursive: true}).filter(f => f.endsWith('.jsonl')).length : 0};
}
