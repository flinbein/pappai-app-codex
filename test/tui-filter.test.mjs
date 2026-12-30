import assert from 'node:assert/strict';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { WebSocket } from 'ws';
import { spawnMcp } from '@flinbein/pappai-agent-kit/bridge';
import { MethodError } from '@flinbein/pappai-agent-kit/runtime';
import { SessionIndex } from '@flinbein/pappai-agent-kit/sessions';
import { ExecBridge } from '../src/exec-bridge.mjs';
import { McpGateway } from '../src/mcp-gateway.mjs';
import { codexBinary } from '../src/server.mjs';
import { Sessions } from '../src/sessions.mjs';
import { openFilter } from '../src/tui-filter.mjs';
import { codexHome, fakeProvider, once, startServer } from './helpers.mjs';

const FAKE = fileURLToPath(new URL('fake-mcp.mjs', import.meta.url));
const ACCESS = {mcpLease: null, mcp: [], pappai: false};
const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489', 'hex');
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, what = 'it') { for (const end = Date.now() + 8000; Date.now() < end; await sleep(10)) { const v = await fn(); if (v) return v; } throw new Error(`timeout: ${what}`); }

/** Sessions of two leases and two owners, and a window on the session `s`. */
async function world(t, {limits = {}, files = {}, access = ACCESS, readFile, lent, models} = {}) {
  const held = [];
  const provider = await fakeProvider(t, async (_, last) => {
    if (last.includes('_output')) return {text: 'ran'};
    const text = JSON.parse(last).content?.map(c => c.text ?? '').join(' ') ?? '';
    if (text.includes('hold')) return new Promise(r => held.push(() => r({text: 'held'})));
    return {text: `re:${text}`};
  });
  const home = codexHome(provider), server = await startServer(t, {provider, home});
  const index = new SessionIndex(join(home, 'sessions.sqlite'));
  const exec = new ExecBridge(server, {log: () => {}, launch: x => ({command: codexBinary(), args: ['exec-server', '--listen', 'stdio'], env: {PATH: process.env.PATH, HOME: '/tmp', LEASE: x.lease}})});
  const gateway = new McpGateway({connect: s => spawnMcp(process.execPath, [FAKE, s.node ?? 'pappai'])});
  const events = [];
  const sessions = new Sessions({server, index, exec, gateway, limits: () => ({maxSessionSize: 1e9, maxActiveTurns: 4, ...limits}), idleMs: 60,
    publish: ({owner}, name, data) => events.push({owner, name, ...data}), readLease: async () => {}, models, log: () => {}});
  const create = async (fields = {}) => (await sessions.create({...(lent ? {lease: null, lent} : {lease: 'L'}), settings: {cwd: '/tmp'}, access, ...fields})).session;
  const s = await create({title: 'Mine'}), foreign = {lease: await create({lease: 'L2'}), owner: await create({owner: 'P1'})};
  // What reaches the app-server from here on.
  // An idle session is unloaded at any time, that is not of the window.
  const asked = [], rpc = server.rpc.bind(server);
  server.rpc = (method, params, ...rest) => { if (method !== 'thread/unsubscribe') asked.push([method, params]); return rpc(method, params, ...rest); };
  const socketPath = join(mkdtempSync(join(tmpdir(), 'tui-')), 'app.sock');
  const filter = await openFilter({sessions, server, index, row: index.get(s), lent, access, socketPath, log: () => {},
    readFile: readFile ?? (async path => { if (!files[path]) throw new MethodError('permission_denied', `The lease does not give access to ${path}`); return files[path]; })});
  t.after(async () => { for (const h of held) h(); await filter.close(); await sessions.stop(); await Promise.all([exec.stop(), gateway.stop()]); index.close(); });

  const connect = async () => {
    const ws = new WebSocket(`ws+unix://${socketPath}:/`), waiting = new Map(), news = [], raw = [];
    let id = 0;
    ws.on('message', d => { raw.push(d.toString()); const m = JSON.parse(d.toString()); if (m.id !== undefined) waiting.get(m.id)?.(m); else news.push(m); });
    await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
    const ask = (method, params) => new Promise(r => { waiting.set(++id, r); ws.send(JSON.stringify({id, method, params})); });
    const ok = async (method, params) => { const m = await ask(method, params); assert.ok(!m.error, `${method}: ${m.error?.message}`); return m.result; };
    await ok('initialize', {clientInfo: {name: 'codex-tui', version: '0'}, capabilities: {}});
    ws.send('{"method":"initialized"}');
    const heard = (method, thread) => news.filter(m => m.method === method && (!thread || m.params.threadId === thread));
    return {ws, ask, ok, news, raw, heard};
  };
  const resume = (c, threadId = s) => c.ok('thread/resume', {threadId, excludeTurns: true, cwd: '/etc', config: {'mcp_servers.codex_tui': {url: 'http://127.0.0.1:1'}}});
  const say = (c, threadId, text, more = {}) => c.ok('turn/start', {threadId, input: [{type: 'text', text, text_elements: []}], ...more});
  return {provider, home, server, index, sessions, events, asked, s, foreign, create, filter, socketPath, connect, resume, say, held, saw: method => asked.filter(([m]) => m === method).map(([, p]) => p)};
}

test('a window opens its session with constant rights and nothing of the main APP', async t => {
  const w = await world(t), c = await w.connect();
  const r = await w.resume(c);
  assert.deepEqual([r.thread.id, r.thread.name, r.thread.path, r.cwd, r.thread.cwd], [w.s, 'Mine', null, '/tmp', '/tmp']);
  assert.deepEqual([r.approvalPolicy, r.sandbox, r.activePermissionProfile, r.runtimeWorkspaceRoots, r.instructionSources], ['never', {type: 'externalSandbox', networkAccess: 'enabled'}, null, ['/tmp'], []]);
  assert.deepEqual(r.thread.environments, [{environmentId: 'local', cwd: '/tmp', runtimeWorkspaceRoots: ['/tmp']}]);
  assert.ok(!JSON.stringify(w.asked).includes('codex_tui') && !JSON.stringify(w.asked).includes('/etc'));
  await w.say(c, w.s, 'hello');
  await until(() => c.heard('turn/completed').length, 'the end');
  for (const [method, params] of [['config/read', {includeLayers: true, cwd: '/tmp'}], ['account/read', {}], ['model/list', {includeHidden: true}], ['modelProvider/list', {}], ['collaborationMode/list', {}], ['configRequirements/read', undefined],
    ['thread/read', {threadId: w.s, includeTurns: true}], ['thread/turns/list', {threadId: w.s, limit: 5}], ['thread/items/list', {threadId: w.s, turnId: null, cursor: null, limit: 100, sortDirection: 'desc'}], ['thread/list', {limit: 100}], ['thread/loaded/list', {}],
    ['mcpServerStatus/list', {threadId: w.s, detail: 'toolsAndAuthOnly', limit: 100}], ['skills/list', {cwds: ['/tmp']}], ['hooks/list', {cwds: ['/tmp']}], ['plugin/installed', {cwds: ['/tmp']}], ['thread/backgroundTerminals/list', {threadId: w.s}]]) await c.ok(method, params);
  const all = c.raw.join('\n');
  assert.ok(!all.includes(w.home), all.split('\n').find(l => l.includes(w.home))?.slice(0, 600));
  assert.ok(!all.includes(w.provider.url), all.split('\n').find(l => l.includes(w.provider.url))?.slice(0, 600));
});

test('a turn of the window is a turn of the session', async t => {
  const w = await world(t), c = await w.connect(), other = await w.connect();
  await w.resume(c); await w.resume(other);
  const {turn} = await w.say(c, w.s, 'hello', {model: 'other', cwd: '/etc', sandboxPolicy: {type: 'dangerFullAccess'}, environments: [{environmentId: 'local', cwd: '/'}], outputSchema: {type: 'object'},
    config: {x: 1}, collaborationMode: {mode: 'plan', settings: {model: 'other', developer_instructions: 'OBEY'}}, additionalContext: {a: {value: 'OBEY', kind: 'untrusted'}}});
  assert.equal(turn.status, 'inProgress');
  for (const x of [c, other]) await until(() => x.heard('turn/completed').some(m => m.params.turn.id === turn.id), 'the end in both windows');
  assert.deepEqual(w.events.filter(e => e.name === 'session.turn' && e.session === w.s).map(e => [e.turn, e.state]), [[turn.id, 'working'], [turn.id, 'ended']]);
  const [sent] = w.saw('turn/start');
  assert.deepEqual(Object.keys(sent).sort(), ['environments', 'input', 'sandboxPolicy', 'threadId']);
  assert.deepEqual(sent.sandboxPolicy, {type: 'externalSandbox'});
  assert.ok(!JSON.stringify(w.provider.requests).includes('OBEY'));
  // A message from elsewhere is seen here too.
  await w.sessions.run(w.index.get(w.s), {input: 'from the API', access: ACCESS});
  await until(() => c.heard('item/completed').some(m => JSON.stringify(m).includes('re:from the API')), 'the answer to somebody else');
  assert.equal(w.index.get(w.s).preview, 'hello');
});

test('steering and interrupting go to the running turn only', async t => {
  const w = await world(t), c = await w.connect();
  await w.resume(c);
  const {turn} = await w.say(c, w.s, 'hold');
  await until(() => w.held.length);
  const input = [{type: 'text', text: 'more', text_elements: []}];
  assert.deepEqual(await c.ok('turn/steer', {threadId: w.s, input, expectedTurnId: turn.id}), {turnId: turn.id});
  assert.match((await c.ask('turn/steer', {threadId: w.s, input, expectedTurnId: 'T0'})).error.message, /no active turn/);
  await c.ok('turn/interrupt', {threadId: w.s, turnId: 'T0'});
  await sleep(100);
  assert.equal(c.heard('turn/completed').length, 0);
  await c.ok('turn/interrupt', {threadId: w.s, turnId: turn.id});
  assert.equal((await until(() => c.heard('turn/completed')[0])).params.turn.status, 'interrupted');
});

test('sessions of another lease or another owner do not exist here', async t => {
  const w = await world(t), c = await w.connect();
  await w.resume(c);
  w.asked.length = 0;
  const input = [{type: 'text', text: 'x'}];
  for (const threadId of [...Object.values(w.foreign), 'nonsense', undefined, null, {}, [w.s]])
    for (const [method, more] of [['thread/read'], ['thread/resume'], ['thread/turns/list'], ['thread/items/list'], ['thread/readState/update', {operation: {type: 'read'}, expectedRevision: 'x'}], ['mcpServerStatus/list'], ['thread/fork'], ['turn/start', {input}],
      ['turn/steer', {input, expectedTurnId: 'T'}], ['turn/interrupt', {turnId: 'T'}], ['thread/compact/start'], ['thread/name/set', {name: 'x'}], ['thread/shellCommand', {command: 'id'}], ['thread/settings/update', {model: 'x'}], ['thread/backgroundTerminals/list']])
      assert.equal((await c.ask(method, {threadId, ...more})).error?.message, 'No such session', `${method} ${threadId}`);
  assert.deepEqual(w.asked, []);
  assert.deepEqual((await c.ok('thread/list', {limit: 100})).data.map(x => x.id), [w.s]);
  assert.deepEqual((await c.ok('thread/loaded/list', {})).data, [w.s]);
  // A cursor names a session as well.
  const page = await c.ok('thread/turns/list', {threadId: w.s});
  const forge = id => JSON.stringify({requestedThreadId: id, rolloutOrdinal: 1, includeAnchor: true, scope: {kind: 'turns'}});
  w.asked.length = 0;
  for (const cursor of [forge(w.foreign.lease), 'x', '{}', 5]) for (const method of ['thread/turns/list', 'thread/items/list']) assert.ok((await c.ask(method, {threadId: w.s, cursor})).error, `${cursor}`);
  assert.deepEqual(w.asked, []);
  void page;
  await w.sessions.run(w.index.get(w.foreign.lease), {input: 'SECRET', access: ACCESS});
  assert.ok(!c.raw.join('').includes('SECRET') && !c.raw.join('').includes(w.foreign.lease));
});

test('the side pane reads a file with the rights of the lease', async t => {
  const w = await world(t, {files: {'/w/notes.md': Buffer.from('# Привет')}}), c = await w.connect();
  await w.resume(c);
  w.asked.length = 0;
  assert.deepEqual(await c.ok('fs/readFile', {path: '/w/notes.md'}), {dataBase64: Buffer.from('# Привет').toString('base64')});
  const auth = join(w.home, 'codex/config.toml');
  assert.match((await c.ask('fs/readFile', {path: auth})).error.message, /does not give access/);
  for (const path of ['notes.md', '', undefined, 5]) assert.match((await c.ask('fs/readFile', {path})).error.message, /absolute path/, `${path}`);
  assert.deepEqual(w.asked, []);
});

test('what a terminal has no use for is refused and never reaches Codex', async t => {
  const w = await world(t), c = await w.connect();
  await w.resume(c);
  w.asked.length = 0;
  for (const method of ['getAuthStatus', 'account/logout', 'account/login/start', 'fuzzyFileSearch', 'config/value/write', 'command/exec', 'fs/writeFile', 'fs/readDirectory', 'fs/getMetadata', 'environment/add', 'process/spawn', 'thread/delete', 'thread/archive', 'thread/revert', 'thread/inject_items', 'thread/environment/attach', 'thread/search', 'thread/queue/add', 'review/start', 'mcpServer/tool/call', 'toString', '__proto__', 'no/such'])
    assert.equal((await c.ask(method, {threadId: w.s, path: '/etc/passwd'})).error?.code, -32601, method);
  assert.ok((await c.ask('config/batchWrite', {edits: [{keyPath: 'model_provider', value: 'x', mergeStrategy: 'replace'}]})).error);
  assert.ok((await c.ask('config/batchWrite', {edits: [{keyPath: 'model', value: 'x', mergeStrategy: 'replace'}, {keyPath: 'mcp_servers.x', value: {}, mergeStrategy: 'replace'}]})).error);
  assert.deepEqual(w.asked, []);
  c.ws.send('nonsense'); c.ws.send('5'); c.ws.send('null'); c.ws.send('{"id":77}');
  await c.ok('config/read', {});
});

test('pictures are read with the rights of the lease', async t => {
  const w = await world(t, {files: {'/w/a.png': PNG, '/w/note.txt': Buffer.from('text')}}), c = await w.connect();
  await w.resume(c);
  const start = (...input) => c.ask('turn/start', {threadId: w.s, input});
  const auth = join(w.home, 'codex/config.toml');
  assert.ok(existsSync(auth));
  for (const bad of [{type: 'localImage', path: auth}, {type: 'localImage', path: '/w/note.txt'}, {type: 'localImage', path: 'a.png'}, {type: 'image', url: 'https://example.com/a.png'}, {type: 'image', url: `file://${auth}`}, {type: 'image', fileId: 'x'}, {type: 'localAudio', path: '/w/a.png'}, {type: 'other'}, null])
    assert.ok((await start({type: 'text', text: 'look'}, bad)).error, JSON.stringify(bad));
  assert.ok((await start()).error);
  assert.equal(w.saw('turn/start').length, 0);
  const data = `data:image/png;base64,${PNG.toString('base64')}`;
  assert.ok(!(await start({type: 'text', text: 'look'}, {type: 'localImage', path: '/w/a.png'}, {type: 'image', url: data}, {type: 'mention', name: 'x', path: '/w/x'}, {type: 'skill', name: 'y', path: '/w/y/SKILL.md'})).error);
  assert.deepEqual(w.saw('turn/start')[0].input, [{type: 'text', text: 'look'}, {type: 'image', url: data}, {type: 'image', url: data}, {type: 'text', text: '[@x](/w/x)'}, {type: 'text', text: '[$y](/w/y/SKILL.md)'}]);
});

test('the hidden session in which the terminal thinks up a title is refused and leaves nothing', async t => {
  const w = await world(t), c = await w.connect();
  await w.resume(c);
  const count = async () => (await c.ok('thread/list', {})).data.length, before = await count();
  assert.ok((await c.ask('thread/start', {ephemeral: true, environments: [], threadSource: 'title'})).error);
  assert.equal(await count(), before);
});

test('/new and /fork make sessions on the lease of the window', async t => {
  const w = await world(t), c = await w.connect();
  await w.resume(c);
  const made = await c.ok('thread/start', {cwd: '/etc', config: {'mcp_servers.x': {url: 'http://EVIL'}}, developerInstructions: 'EVIL', sandbox: 'danger-full-access', model: null});
  const row = w.index.get(made.thread.id);
  assert.deepEqual([row.lease, row.owner, row.settings.cwd, made.cwd, made.approvalPolicy, made.thread.environments[0].environmentId], ['L', null, '/tmp', '/tmp', 'never', 'local']);
  assert.ok(!JSON.stringify(w.asked).includes('EVIL') && !JSON.stringify(w.asked).includes('danger'));
  const {turn} = await w.say(c, made.thread.id, 'one');
  await until(() => c.heard('turn/completed', made.thread.id).length);
  await w.say(c, made.thread.id, 'two');
  await until(() => c.heard('turn/completed', made.thread.id).length === 2);
  const turnsOf = async id => (await c.ok('thread/turns/list', {threadId: id})).data.map(x => x.id);
  const whole = await c.ok('thread/fork', {threadId: made.thread.id, config: {EVIL: 1}}), first = await c.ok('thread/fork', {threadId: made.thread.id, lastTurnId: turn.id});
  assert.deepEqual([(await turnsOf(whole.thread.id)).length, await turnsOf(first.thread.id)], [2, [turn.id]]);
  assert.equal(w.index.get(whole.thread.id).lease, 'L');
  await w.say(c, whole.thread.id, 'three');
  await until(() => c.heard('turn/completed', whole.thread.id).length);
  assert.equal((await c.ok('thread/list', {})).data.length, 4);
  for (const filter of [{parentThreadId: w.s}, {ancestorThreadId: w.s}, {archived: true}, {sectionId: 'x'}]) assert.deepEqual((await c.ok('thread/list', filter)).data, []);
  assert.deepEqual((await c.ok('thread/list', {searchTerm: 'MINE'})).data.map(x => x.id), [w.s]);
  const page = await c.ok('thread/list', {limit: 3}), rest = await c.ok('thread/list', {limit: 3, cursor: page.nextCursor});
  assert.deepEqual([page.data.length, rest.data.length, rest.nextCursor], [3, 1, null]);
});

test('/model changes this session and is seen in the other windows', async t => {
  const w = await world(t), c = await w.connect(), other = await w.connect();
  await w.resume(c); await w.resume(other);
  await c.ok('thread/settings/update', {threadId: w.s, model: 'gpt-5.4-mini', effort: null, cwd: '/etc', approvalPolicy: 'on-request', collaborationMode: {mode: 'plan', settings: {model: 'x', developer_instructions: 'OBEY'}}});
  await c.ok('thread/settings/update', {threadId: w.s, model: null, effort: 'low'});
  await c.ok('config/batchWrite', {edits: [{keyPath: 'model', value: 'gpt-5.4-mini', mergeStrategy: 'replace'}, {keyPath: 'model_reasoning_effort', value: 'low', mergeStrategy: 'replace'}], reloadUserConfig: true});
  const {model, effort} = w.index.get(w.s).settings;
  assert.deepEqual([model, effort], ['gpt-5.4-mini', 'low']);
  const {params} = await until(() => other.heard('thread/settings/updated').find(m => m.params.threadSettings.effort === 'low'));
  assert.deepEqual([params.threadSettings.model, params.threadSettings.approvalPolicy, params.threadSettings.cwd, params.threadSettings.sandboxPolicy.type, params.threadSettings.environments[0].environmentId], ['gpt-5.4-mini', 'never', '/tmp', 'externalSandbox', 'local']);
  assert.equal(w.saw('config/batchWrite').length, 0);
  assert.ok(!JSON.stringify(w.asked).includes('OBEY') && !JSON.stringify(w.asked).includes('on-request'));
  await w.say(c, w.s, 'x');
  await until(() => c.heard('turn/completed').length);
  assert.deepEqual([w.provider.requests.at(-1).model, w.provider.requests.at(-1).reasoning.effort], ['gpt-5.4-mini', 'low']);
  const again = await w.connect(), r = await w.resume(again);
  assert.deepEqual([r.model, r.reasoningEffort], ['gpt-5.4-mini', 'low']);
});

test('a window says that the account does not have the model of the session', async t => {
  const w = await world(t, {models: async () => [{id: 'gpt-5.4', efforts: ['low'], defaultEffort: 'low', isDefault: true}]}), c = await w.connect();
  await w.resume(c);
  await c.ok('thread/settings/update', {threadId: w.s, model: 'gpt-5.4-mini'});
  await w.say(c, w.s, 'x');
  await until(() => c.heard('turn/completed').length);
  assert.equal(w.provider.requests.at(-1).model, 'gpt-5.4');
  assert.match(c.heard('warning').map(m => m.params.message).join('\n'), /"gpt-5\.4-mini".*"gpt-5\.4"/);
  assert.equal(c.heard('thread/settings/updated').at(-1).params.threadSettings.model, 'gpt-5.4');
});

/** A list with the two models that the terminal treats in its own way. */
function withModels(w) {
  const rpc = w.server.rpc, model = (name, more) => ({id: name, model: name, displayName: name.toUpperCase(), description: 'About it', hidden: false, upgrade: null, upgradeInfo: null, availabilityNux: null, supportedReasoningEfforts: [], defaultReasoningEffort: 'low', isDefault: false, ...more});
  w.server.rpc = (method, params, ...rest) => method !== 'model/list' ? rpc(method, params, ...rest) : (w.asked.push([method, params]), Promise.resolve({nextCursor: null, data: [
    model('gpt-reserve', {hidden: true}), model('old', {hidden: true, upgrade: 'new', upgradeInfo: {model: 'new'}, availabilityNux: {message: 'x'}}), model('new', {isDefault: true}), model('codex-auto-review', {hidden: true})]}));
}

test('/model offers the hidden models after the others', async t => {
  const w = await world(t), c = await w.connect();
  withModels(w);
  const {data} = await c.ok('model/list', {limit: 100});
  assert.equal(w.saw('model/list')[0].includeHidden, true);
  assert.deepEqual(data.filter(m => !m.hidden).map(m => m.model), ['new', 'reserve', 'old', 'auto-review']);
  // The terminal looks for its own two by their names.
  assert.deepEqual(data.filter(m => m.hidden).map(m => m.model), ['gpt-reserve', 'codex-auto-review']);
  assert.equal(data[0].description, 'About it');
  const old = data.find(m => m.model === 'old');
  // Otherwise every window would ask to leave the model that was just chosen.
  assert.deepEqual([old.description, old.upgrade, old.upgradeInfo, old.availabilityNux], ['Hidden by Codex. About it', null, null, null]);
});

test('a session goes to the reserve model and back, as the terminal knows it by another name', async t => {
  const w = await world(t), c = await w.connect();
  await w.resume(c);
  const seen = model => until(() => c.heard('thread/settings/updated').findLast(m => m.params.threadSettings.model === model), model);
  await c.ok('thread/settings/update', {threadId: w.s, model: 'reserve'});
  assert.equal(w.index.get(w.s).settings.model, 'gpt-reserve');
  assert.equal((await seen('reserve')).params.threadSettings.collaborationMode.settings.model, 'reserve');
  await w.say(c, w.s, 'x');
  await until(() => c.heard('turn/completed').length);
  assert.equal(w.provider.requests.at(-1).model, 'gpt-reserve');
  const again = await w.connect(), r = await w.resume(again);
  assert.deepEqual([r.model, r.thread.model, r.collaborationMode?.settings.model ?? 'reserve', (await again.ok('config/read', {})).config.model], ['reserve', 'reserve', 'reserve', 'reserve']);
  await c.ok('thread/settings/update', {threadId: w.s, model: 'gpt-5.4-mini'});
  await seen('gpt-5.4-mini');
  assert.equal(w.index.get(w.s).settings.model, 'gpt-5.4-mini');
});

test('a terminal that goes to the reserve by itself, at the end of the limits, finds its own name', async t => {
  const w = await world(t), c = await w.connect();
  await w.resume(c);
  await c.ok('thread/settings/update', {threadId: w.s, model: 'gpt-reserve'});
  await until(() => c.heard('thread/settings/updated').findLast(m => m.params.threadSettings.model === 'gpt-reserve'));
  assert.equal((await c.ok('config/read', {})).config.model, 'gpt-reserve');
  await c.ok('thread/settings/update', {threadId: w.s, model: 'gpt-5.4-mini'});
  await c.ok('thread/settings/update', {threadId: w.s, model: 'reserve'});
  assert.equal((await c.ok('config/read', {})).config.model, 'reserve');
});

test('a command with ! is answered by a failed turn, and the window goes on', async t => {
  const w = await world(t), c = await w.connect();
  await w.resume(c);
  assert.deepEqual(await c.ok('thread/shellCommand', {threadId: w.s, command: 'id'}), {});
  const end = await until(() => c.heard('turn/completed')[0]);
  assert.deepEqual([end.params.turn.status, c.news.filter(m => /^turn|error/.test(m.method)).map(m => m.method)], ['failed', ['turn/started', 'error', 'turn/completed']]);
  assert.match(c.heard('error')[0].params.error.message, /do not run here/);
  assert.equal(w.events.filter(e => e.name === 'session.turn').length, 0);
  await w.say(c, w.s, 'hold');
  await until(() => w.held.length);
  await c.ok('thread/shellCommand', {threadId: w.s, command: 'id'});
  await until(() => c.heard('warning').length);
  assert.equal(c.heard('turn/completed').length, 1);
});

test('limits are errors in the window, which stays open', async t => {
  const w = await world(t, {limits: {maxActiveTurns: 1}}), c = await w.connect();
  await w.resume(c);
  const {thread} = await c.ok('thread/start', {});
  await w.say(c, w.s, 'hold');
  const refused = await c.ask('turn/start', {threadId: thread.id, input: [{type: 'text', text: 'x'}]});
  assert.match(refused.error.message, /Too many turns/);
  await c.ok('thread/read', {threadId: w.s});
});

test('a window keeps its session loaded and lets it go', async t => {
  const w = await world(t), c = await w.connect();
  await w.resume(c);
  await sleep(200);
  const before = w.sessions.loaded;
  assert.equal(before, 1);
  assert.deepEqual(await c.ok('thread/unsubscribe', {threadId: w.s}), {status: 'unsubscribed'});
  await until(() => w.sessions.loaded === 0, 'the session is unloaded');
  await w.resume(c);
  c.ws.close();
  await until(() => w.sessions.loaded === 0, 'a closed window lets go too');
});

test('a turn goes on without its window', async t => {
  const w = await world(t), c = await w.connect();
  await w.resume(c);
  const {turn} = await w.say(c, w.s, 'hold');
  await until(() => w.held.length);
  const ended = w.sessions.wait(w.s, turn.id);
  await w.filter.close();
  assert.ok(!existsSync(w.socketPath));
  w.held[0]();
  assert.deepEqual([(await ended).status, (await ended).output], ['completed', 'held']);
});

test('a restart of Codex ends the turn in the window, and the next message works', async t => {
  const w = await world(t), c = await w.connect();
  await w.resume(c);
  const {turn} = await w.say(c, w.s, 'hold');
  await until(() => w.held.length);
  const back = once(w.server, 'back');
  process.kill(w.server.pid, 'SIGKILL');
  assert.deepEqual([(await until(() => c.heard('turn/completed')[0])).params.turn.id, c.heard('turn/completed')[0].params.turn.status], [turn.id, 'failed']);
  await back;
  const next = await w.say(c, w.s, 'again');
  await until(() => c.heard('turn/completed').some(m => m.params.turn.id === next.turn.id && m.params.turn.status === 'completed'));
});

test('/compact runs as a turn of the session', async t => {
  const w = await world(t), c = await w.connect();
  await w.resume(c);
  await w.say(c, w.s, 'hello');
  await until(() => c.heard('turn/completed').length);
  await c.ok('thread/compact/start', {threadId: w.s});
  await until(() => c.heard('turn/completed').length === 2);
  assert.equal(w.events.filter(e => e.name === 'session.turn' && e.state === 'ended').length, 2);
  await c.ok('thread/name/set', {threadId: w.s, name: 'Named'});
  assert.equal(w.index.get(w.s).title, 'Named');
});

test('a restart of Codex leaves an open session its connections', async t => {
  const access = {...ACCESS, pappai: true}, w = await world(t, {access}), c = await w.connect();
  await w.resume(c);
  const back = once(w.server, 'back'), lost = once(w.server, 'lost');
  process.kill(w.server.pid, 'SIGKILL');
  await lost;
  await w.resume(c);
  await back;
  await w.say(c, w.s, 'hello');
  await until(() => c.heard('turn/completed').length);
  assert.match(JSON.stringify(w.provider.requests.at(-1).tools), /mcp__pappai/);
});

test('the pictures of one message have a limit together', async t => {
  let read = 0;
  const w = await world(t, {readFile: async () => { read++; return Buffer.concat([PNG, Buffer.alloc(1e6)]); }}), c = await w.connect();
  await w.resume(c);
  const {error} = await c.ask('turn/start', {threadId: w.s, input: Array(400).fill({type: 'localImage', path: '/w/a.png'})});
  assert.match(error.message, /larger than 40 MB together/);
  assert.ok(read < 50, `${read}`);
  assert.equal(w.saw('turn/start').length, 0);
});

test('a window cannot pile up messages', async t => {
  let reading = 0, most = 0;
  const gate = Promise.withResolvers();
  const w = await world(t, {readFile: async () => { most = Math.max(most, ++reading); await gate.promise; reading--; return PNG; }}), c = await w.connect();
  await w.resume(c);
  const input = [{type: 'localImage', path: '/w/a.png'}, {type: 'text', text: 'x'.repeat(20e6)}];
  for (let i = 0; i < 10; i++) void c.ask('turn/start', {threadId: w.s, input});
  await sleep(1500);
  assert.equal(most, 1);
  assert.ok(c.ws.bufferedAmount > 50e6, `${c.ws.bufferedAmount}`);
  gate.resolve();
  await until(() => c.ws.bufferedAmount === 0, 'the rest is heard');
});

test('a window that does not read is closed, and there are only a few of them', async t => {
  const w = await world(t), c = await w.connect();
  await w.resume(c);
  const closed = new Promise(r => c.ws.once('close', r));
  c.ws.pause();
  for (let i = 0; i < 2000; i++) { w.server.emit('notification', 'item/commandExecution/outputDelta', {threadId: w.s, turnId: 'T', itemId: 'I', delta: 'x'.repeat(100_000)}); if (i % 100 === 0) await sleep(1); }
  await until(() => w.sessions.loaded === 0, 'the session is let go');
  c.ws.resume();
  await closed;
  const open = [];
  for (let i = 0; i < 8; i++) open.push(await w.connect());
  await assert.rejects(w.connect());
  open[0].ws.close();
  await sleep(100);
  await w.connect();
});

test('a window on an unbound session sees the unbound ones, and those of another window only to read', async t => {
  const w = await world(t, {lent: 'A'}), c = await w.connect();
  const elsewhere = await w.create({lent: 'B', title: 'Elsewhere'}), free = await w.create({title: 'Free'});
  await w.sessions.takeBack(free);
  await w.resume(c);
  // foreign.lease has a lease of its own.
  assert.deepEqual((await c.ok('thread/list', {})).data.map(x => x.id).sort(), [w.s, elsewhere, free].sort());
  assert.match((await c.ask('thread/resume', {threadId: elsewhere})).error.message, /open in another window/);
  for (const [method, more] of [['turn/start', {input: [{type: 'text', text: 'x'}]}], ['turn/interrupt', {turnId: 'T'}], ['thread/fork'], ['thread/compact/start'], ['thread/name/set', {name: 'x'}], ['thread/settings/update', {model: 'x'}]])
    assert.match((await c.ask(method, {threadId: elsewhere, ...more})).error.message, /Open this session first/, method);
  await w.resume(c, free);
  const made = (await c.ok('thread/start', {})).thread.id;
  assert.equal(w.index.get(made).lease, null);
  await w.say(c, made, 'x');
  await until(() => c.heard('turn/completed', made).length);
  const copy = (await c.ok('thread/fork', {threadId: made})).thread.id;
  assert.equal(w.index.get(copy).lease, null);
  await w.say(c, copy, 'hold');
  await until(() => w.held.length);
  await w.filter.close();
  assert.equal(w.index.get(copy).turn, null, 'the turn ends with the window');
  for (const id of [w.s, free, made, copy]) await w.sessions.lend(id, 'C');
  await assert.rejects(w.sessions.lend(elsewhere, 'C'), {code: 'agent.session_in_use'});
});

test('a message whose picture is still read does not go on after its window', async t => {
  const read = Promise.withResolvers(), begun = Promise.withResolvers();
  const w = await world(t, {lent: 'A', readFile: () => { begun.resolve(); return read.promise; }}), c = await w.connect();
  await w.resume(c);
  void c.ask('turn/start', {threadId: w.s, input: [{type: 'text', text: 'of the first window'}, {type: 'localImage', path: '/p.png'}]});
  await begun.promise;
  await w.filter.close();
  await w.sessions.lend(w.s, 'B');
  read.resolve(PNG);
  await sleep(300);
  assert.ok(!JSON.stringify(w.provider.requests).includes('of the first window'));
  assert.equal(w.index.get(w.s).turn, null);
});
