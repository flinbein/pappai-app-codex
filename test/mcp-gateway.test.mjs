import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { spawnMcp } from '@flinbein/pappai-agent-kit/bridge';
import { McpGateway, serverCommands } from '../src/mcp-gateway.mjs';
import { fakeProvider, once, startServer } from './helpers.mjs';

const FAKE = fileURLToPath(new URL('fake-mcp.mjs', import.meta.url));
async function world(t, failures = {}) {
  const spawned = [];
  const gateway = new McpGateway({connect: (server, session) => { spawned.push([server.node ?? 'pappai', session]); return spawnMcp(process.execPath, [FAKE, server.node ? `GitHub ${server.node}` : 'pappai', ...(failures[server.node] ? [failures[server.node]] : [])]); }});
  t.after(() => gateway.stop());
  return {gateway, spawned};
}
const post = (config, body, headers = config.http_headers) => fetch(config.url, {method: 'POST', headers: {'content-type': 'application/json', ...headers}, body: JSON.stringify({jsonrpc: '2.0', ...body})});
const call = async (config, name, id = 1) => (await post(config, {id, method: 'tools/call', params: {name, arguments: {}}})).json();
const handshake = async config => (await post(config, {id: 0, method: 'initialize', params: {protocolVersion: '2025-06-18', capabilities: {}, clientInfo: {name: 't', version: '1'}}})).json();

test('Codex sees the tools of both kinds of servers and calls them', async t => {
  const provider = await fakeProvider(t, (_, last) => last.includes('_output') ? {text: 'done'} : {call: {name: 'whoami', namespace: 'mcp__github_a'}});
  const server = await startServer(t, {provider});
  const {gateway, spawned} = await world(t);
  const link = await gateway.open({lease: 'L', mcpLease: 'M', mcp: [{node: 'A'}], pappai: true});
  assert.deepEqual(await link.probe(), [{node: 'A', ok: true}]);
  const {thread} = await server.rpc('thread/start', {cwd: server.emptyDir, environments: [], config: {mcp_servers: link.config()}});
  link.bind(thread.id);
  const done = once(server, 'turn/completed');
  await server.rpc('turn/start', {threadId: thread.id, input: [{type: 'text', text: 'go'}]});
  assert.equal((await done).turn.status, 'completed');
  assert.match(JSON.stringify(provider.requests.at(-1).input.at(-1)), /GitHub A 1/);
  assert.deepEqual(spawned, [['A', undefined], ['pappai', thread.id]]);
  assert.ok(provider.requests[0].tools.some(x => x.name === 'mcp__pappai'));
});

test('a token opens only the servers of its own session', async t => {
  const {gateway} = await world(t);
  const [a, b] = await Promise.all([1, 2].map(() => gateway.open({lease: 'L', mcpLease: 'M', mcp: [{node: 'A'}], pappai: false})));
  await a.probe(); await b.probe();
  const [ca, cb] = [a, b].map(l => Object.values(l.config())[0]);
  assert.equal(Object.keys(a.config()).length, 1);
  assert.equal((await post(ca, {id: 1, method: 'tools/list'}, {})).status, 401);
  assert.equal((await post(ca, {id: 1, method: 'tools/list'}, cb.http_headers)).status, 401);
  assert.equal((await post(ca, {id: 1, method: 'tools/list'})).status, 200);
  a.close();
  assert.equal((await post(ca, {id: 1, method: 'tools/list'})).status, 401);
});

test('a lost server fails the call in flight and serves the next one', async t => {
  const {gateway} = await world(t);
  const link = await gateway.open({lease: 'L', mcpLease: 'M', mcp: [{node: 'A'}], pappai: false});
  await link.probe();
  const [config] = Object.values(link.config());
  await handshake(config);
  assert.match((await call(config, 'crash')).error.message, /connection was lost/);
  assert.equal((await call(config, 'whoami', 1)).result.content[0].text, 'GitHub A 1');
});

test('equal request IDs of Codex do not mix the answers', async t => {
  const {gateway} = await world(t);
  const link = await gateway.open({lease: 'L', mcpLease: 'M', mcp: [{node: 'A'}], pappai: false});
  await link.probe();
  const [config] = Object.values(link.config());
  const answers = await Promise.all([1, 2, 3].map(() => call(config, 'whoami', 5)));
  assert.deepEqual([answers.map(a => a.id), new Set(answers.map(a => a.result.content[0].text)).size], [[5, 5, 5], 3]);
});

test('a refused connection is named with the permission it needs and works once it is given', async t => {
  const failures = {B: 'pappai.permission_denied', C: 'auth_missing'};
  const {gateway} = await world(t, failures);
  const link = await gateway.open({lease: 'L', mcpLease: 'M', mcp: [{node: 'A'}, {node: 'B'}, {node: 'C'}], pappai: false});
  const t0 = performance.now();
  assert.deepEqual(await link.probe(), [{node: 'A', ok: true},
    {node: 'B', ok: false, error: {code: 'pappai.permission_denied', hint: 'Give this APP the permission {"node":"B","methods":"mcp.use"}'}},
    {node: 'C', ok: false, error: {code: 'auth_missing', hint: 'refused'}}]);
  assert.ok(performance.now() - t0 < 2000);
  assert.deepEqual(Object.keys(link.config()), ['github_a', 'mcp_2', 'mcp_3']);
  delete failures.B;
  assert.equal((await call(link.config().mcp_2, 'whoami')).result.content[0].text, 'GitHub B 1');
});

test('names stay the same for a session that is loaded again', async t => {
  const {gateway} = await world(t);
  const first = await gateway.open({lease: 'L', mcpLease: 'M', mcp: [{node: 'A'}], pappai: true});
  await first.probe();
  const again = await gateway.open({lease: 'L', mcpLease: 'M', mcp: [{node: 'B'}, {node: 'A'}], pappai: true, names: first.names});
  assert.deepEqual(Object.keys(again.config()), ['mcp_1', 'github_a', 'pappai']);
});

test('the servers are reached through the leases', () => {
  assert.deepEqual(serverCommands({lease: 'L', mcpLease: 'M'}, {node: 'A', tools: {allow: ['x']}}), ['--as', 'M', 'call', 'A', 'mcp.use', '{"tools":{"allow":["x"]}}', '--stdin', '--stdout']);
  assert.deepEqual(serverCommands({lease: 'L', mcpLease: 'M'}, {node: 'A'}), ['--as', 'M', 'call', 'A', 'mcp.use', '{}', '--stdin', '--stdout']);
  assert.deepEqual(serverCommands({lease: 'L', mcpLease: null}, {node: 'A'}), ['call', 'A', 'mcp.use', '{}', '--stdin', '--stdout']);
  const own = serverCommands({lease: 'L', mcpLease: 'M'}, {pappai: true}, 'S');
  assert.deepEqual(own.slice(0, 6), ['--as', 'L', '--tag', 'session=S', 'mcp', '--tools']);
  assert.ok(!/exec|subscribe/.test(own[6]) && own[6].includes('pappai_call'));
});

test('the image tool has a name of its own beside foreign servers', async t => {
  const {gateway} = await world(t);
  const open = (names, node = 'A') => gateway.open({lease: 'L', mcpLease: 'M', mcp: [{node}], pappai: true, names, draw: async () => ({})});
  assert.deepEqual(Object.keys((await open()).config()), ['mcp_1', 'pappai', 'images']);
  // A session that had such a server before there were images keeps its name.
  assert.deepEqual(Object.keys((await open({A: 'images'})).config()), ['images', 'pappai', 'images_2']);
  const own = new McpGateway({connect: () => spawnMcp(process.execPath, [FAKE, 'Images'])});
  t.after(() => own.stop());
  for (const draw of [async () => ({}), null]) {
    const link = await own.open({lease: 'L', mcpLease: 'M', mcp: [{node: 'X'}], pappai: false, draw});
    await link.probe();
    assert.equal(link.names.X, 'images_2');
  }
});

test('the image tool answers with the result or the error in words', async t => {
  const {gateway} = await world(t), asked = [];
  const link = await gateway.open({lease: 'L', mcpLease: null, mcp: [], pappai: false, draw: async (args, signal) => {
    asked.push(args);
    if (args.prompt === 'busy') throw Object.assign(new Error('Too many turns'), {code: 'agent.busy'});
    return {path: args.out, width: 1, height: 2, bytes: 3};
  }});
  const {images} = link.config();
  assert.equal((await handshake(images)).result.serverInfo.name, 'images');
  const {result: {tools: [tool]}} = await (await post(images, {id: 1, method: 'tools/list'})).json();
  assert.deepEqual([tool.name, tool.inputSchema.required], ['imagegen', ['prompt', 'out']]);
  const use = async args => (await (await post(images, {id: 2, method: 'tools/call', params: {name: 'imagegen', arguments: args}})).json()).result;
  assert.deepEqual(JSON.parse((await use({prompt: 'p', out: '/a.png'})).content[0].text), {path: '/a.png', width: 1, height: 2, bytes: 3});
  const failed = await use({prompt: 'busy', out: '/a.png'});
  assert.deepEqual([failed.isError, JSON.parse(failed.content[0].text)], [true, {code: 'agent.busy', message: 'Too many turns'}]);
  for (const bad of [{}, {prompt: 'p'}, {prompt: 'p', out: '/a', references: 'x'}, {prompt: 5, out: '/a'}]) assert.equal((await use(bad)).isError, true);
  assert.equal(asked.length, 2);
});
