import assert from 'node:assert/strict';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { spawnMcp } from '@flinbein/pappai-agent-kit/bridge';
import { Gate } from '@flinbein/pappai-agent-kit/accounts';
import { MethodError } from '@flinbein/pappai-agent-kit/runtime';
import { SessionIndex } from '@flinbein/pappai-agent-kit/sessions';
import { ExecBridge } from '../src/exec-bridge.mjs';
import { McpGateway } from '../src/mcp-gateway.mjs';
import { codexBinary } from '../src/server.mjs';
import { createReads } from '../src/read.mjs';
import { Sessions } from '../src/sessions.mjs';
import { codexHome, fakeProvider, once, startServer } from './helpers.mjs';

const FAKE = fileURLToPath(new URL('fake-mcp.mjs', import.meta.url));
const ACCESS = {mcpLease: null, mcp: [], pappai: false};
const sleep = ms => new Promise(r => setTimeout(r, ms));
const until = async test => { while (!test()) await sleep(5); };

/** Answers `hold` when the test lets it, `run CMD` with a command, everything else with `re:`. */
async function world(t, {limits = {}, answer, failures = {}, ...options} = {}) {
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

test('a switch of the account lets a turn end, and what comes meanwhile runs after it in the same sessions', async t => {
  let w;
  const gate = new Gate({turns: () => w.sessions.turns});
  w = await world(t, {gate});
  const [a, b, c, d] = [await w.create(), await w.create(), await w.create(), await w.create()], abort = new AbortController();
  const {turn} = await w.send(a, 'hold'), end = w.sessions.wait(a, turn);
  await w.holding();
  gate.close();
  let restarted = false;
  const used = gate.idle().then(() => w.server.restart(async () => { restarted = true; })).then(() => gate.open());
  const later = [w.run(b, 'two'), w.sessions.execute({input: 'three', settings: {}, access: ACCESS})];
  const left = [w.send(c, 'x', {signal: abort.signal}), w.send(d, 'x'), w.sessions.compact({session: c}, {access: ACCESS, signal: abort.signal})].map(p => p.then(() => 'sent', e => e.code));
  assert.deepEqual(await w.send(a, 'joins'), {turn, started: false});
  await sleep(100);
  abort.abort(); await w.sessions.interrupt({session: d});
  assert.deepEqual([await Promise.all(left), gate.count, restarted], [Array(3).fill('agent.turn_failed'), 1, false]);
  while (w.index.get(a).turn) { w.held.shift()?.(); await sleep(5); }
  assert.equal((await end).status, 'completed');
  await used;
  assert.deepEqual((await Promise.all(later)).map(r => r.output), ['re:two', 're:three']);
  assert.equal((await w.run(a, 'four')).output, 're:four');
  assert.match(JSON.stringify(w.provider.requests.at(-1)), /joins/);
});

test('a switch that does not wait interrupts turns and tasks', async t => {
  let w;
  const gate = new Gate({turns: () => w.sessions.turns});
  w = await world(t, {gate});
  const a = await w.create(), {turn} = await w.send(a, 'hold'), end = w.sessions.wait(a, turn), task = w.sessions.execute({input: 'hold', settings: {}, access: ACCESS}).then(() => null, e => e.code);
  await w.holding(2);
  assert.equal(gate.count, 2);
  gate.close();
  await w.sessions.interruptAll();
  assert.deepEqual([(await end).status, await task], ['interrupted', 'agent.turn_failed']);
  await gate.idle();
  gate.open();
});

test('a session is made without a turn, survives a restart of Codex and runs commands in its environment', async t => {
  const w = await world(t);
  const s = await w.create({title: 'T', settings: {instructions: 'BE BRIEF', model: 'gpt-5.4', effort: 'high'}});
  assert.deepEqual([w.index.get(s).title, w.index.get(s).turn, w.events], ['T', null, [{owner: null, name: 'sessions.changed', session: s, change: 'created'}]]);
  const back = once(w.server, 'back');
  process.kill(w.server.pid, 'SIGKILL');
  await back;
  const r = await w.run(s, 'run echo "[$SESSION]"');
  assert.deepEqual([r.status, r.output], ['completed', 'ran']);
  const [first, second] = w.provider.requests;
  assert.ok(JSON.stringify(second.input.at(-1)).includes(`[${s}]`));
  assert.ok(JSON.stringify(first.input).includes('BE BRIEF') && JSON.stringify(first.input).includes('pappai'));
  assert.equal(first.reasoning.effort, 'high');
  assert.equal(w.index.get(s).preview, 'run echo "[$SESSION]"');
  assert.ok(w.index.get(s).state.usage.tokens > 0);
});

test('a message starts a turn, joins it or is refused, as its condition says', async t => {
  const w = await world(t);
  const s = await w.create();
  await assert.rejects(w.send(s, 'x', {turn: 'T0'}), {code: 'agent.turn_ended'});
  const first = await w.send(s, 'hold');
  assert.equal(first.started, true);
  await w.holding();
  assert.deepEqual(await w.send(s, 'more'), {turn: first.turn, started: false});
  assert.deepEqual(await w.send(s, 'again', {turn: first.turn}), {turn: first.turn, started: false});
  await assert.rejects(w.send(s, 'x', {turn: 'new'}), {code: 'agent.busy'});
  await assert.rejects(w.send(s, 'x', {turn: 'T0'}), {code: 'agent.turn_ended'});
  w.held[0]();
  const {status, output} = await w.sessions.wait(s, first.turn);
  assert.deepEqual([status, output], ['completed', 're:again']);
  await assert.rejects(w.send(s, 'x', {turn: first.turn}), {code: 'agent.turn_ended'});
  const next = await w.send(s, 'x', {turn: 'new'});
  assert.ok(next.started && next.turn !== first.turn);
  await w.sessions.wait(s, next.turn);
  assert.match(JSON.stringify(w.provider.requests.at(-1).input), /more.*again/);
});

test('messages sent at the same moment make one turn', async t => {
  const w = await world(t);
  const s = await w.create();
  const sent = await Promise.all(['hold', 'b', 'c'].map(x => w.send(s, x)));
  assert.deepEqual([new Set(sent.map(x => x.turn)).size, sent.filter(x => x.started).length], [1, 1]);
  await w.holding(); w.held[0]();
  await w.sessions.wait(s, sent[0].turn);
  assert.equal(w.named('session.turn').filter(e => e.state === 'working').length, 1);
});

test('events tell the end once, after the history has everything', async t => {
  const w = await world(t);
  const s = await w.create({owner: 'P1', lessor: 'A'});
  let atEnd;
  const {turn} = await w.send(s, 'run sleep 0.4; echo hi');
  const seen = new Promise(r => { const wait = setInterval(() => { if (w.named('session.turn.output').length) { clearInterval(wait); r(); } }, 1); });
  await seen;
  atEnd = (await w.server.rpc('thread/items/list', {threadId: s})).data.map(e => e.item.type);
  assert.deepEqual(atEnd, ['userMessage', 'commandExecution', 'agentMessage']);
  await sleep(300);
  assert.deepEqual(w.named('session.turn').map(e => [e.owner, e.lessor, e.turn, e.state, e.status]), [['P1', 'A', turn, 'working', undefined], ['P1', 'A', turn, 'ended', 'completed']]);
  assert.deepEqual(w.named('session.turn.output').map(e => [e.turn, e.status, e.output]), [[turn, 'completed', 'ran']]);
  const order = w.events.map(e => e.name + (e.state ?? ''));
  assert.deepEqual(order.slice(-3), ['session.changed', 'session.turnended', 'session.turn.output']);
  const changes = w.named('session.changed').length;
  assert.ok(changes >= 2 && changes <= 5, `${changes} changes`);
});

test('a restart of Codex in a turn fails it once and the next turn works', async t => {
  const w = await world(t);
  const s = await w.create();
  const {turn} = await w.send(s, 'hold');
  await w.holding();
  const waiting = w.sessions.wait(s, turn), back = once(w.server, 'back');
  process.kill(w.server.pid, 'SIGKILL');
  assert.deepEqual(await waiting, {turn, status: 'failed', error: 'the app restarted'});
  await back;
  assert.equal(w.named('session.turn').filter(e => e.state === 'ended').length, 1);
  assert.ok(w.index.wasCut(s, turn));
  assert.equal((await w.run(s, 'next')).output, 're:next');
});

test('turns that ran when the APP died are closed at its start', async t => {
  const w = await world(t);
  const s = await w.create();
  w.index.update(s, {turn: 'T1'});
  w.sessions.recover();
  assert.deepEqual(w.named('session.turn'), [{owner: null, name: 'session.turn', session: s, turn: 'T1', state: 'ended', status: 'failed', error: 'the app restarted'}]);
  assert.deepEqual([w.index.get(s).turn, w.index.get(s).state.lastTurn], [null, 'T1']);
});

test('an interruption stops the command and leaves the session usable', async t => {
  const w = await world(t);
  const s = await w.create();
  await w.sessions.interrupt(w.index.get(s));
  const {turn} = await w.send(s, 'run sleep 47');
  while (!w.sessions.running(s).length) await sleep(5);
  await w.sessions.interrupt(w.index.get(s));
  assert.equal((await w.sessions.wait(s, turn)).status, 'interrupted');
  assert.deepEqual(w.sessions.running(s), []);
  assert.equal((await w.run(s, 'next')).output, 're:next');
});

test('a turn that failed says why; a sign-in that ended is reported', async t => {
  const w = await world(t);
  const s = await w.create();
  const failed = await w.run(s, 'fail');
  assert.deepEqual([failed.status, failed.error, failed.output], ['failed', 'bad thing', undefined]);
  assert.equal(w.expired.length, 0);
  assert.equal((await w.run(s, '401')).status, 'failed');
  assert.equal(w.expired.length, 1);
});

test('limits and leases refuse a message before Codex sees it', async t => {
  const limits = {maxActiveTurns: 1};
  const w = await world(t, {limits});
  const a = await w.create(), b = await w.create({lease: 'K'});
  const {turn} = await w.send(a, 'hold');
  await assert.rejects(w.send(b, 'x'), {code: 'agent.busy'});
  await assert.rejects(w.sessions.execute({input: 'x', lease: 'L', settings: {}, access: ACCESS}), {code: 'agent.busy'});
  await w.holding(); w.held[0]();
  await w.sessions.wait(a, turn);
  w.leases.K = 'suspended';
  await assert.rejects(w.send(b, 'x'), {code: 'lease_suspended'});
  w.leases.K = 'gone';
  await assert.rejects(w.send(b, 'x'), {code: 'lease_revoked'});
  delete w.leases.K;
  const before = w.provider.requests.length;
  limits.maxSessionSize = 10;
  await assert.rejects(w.send(a, 'x'), {code: 'agent.session_too_large'});
  assert.equal(w.provider.requests.length, before);
});

test('MCP connections: a strict session is refused, another one names what is missing', async t => {
  const w = await world(t, {failures: {B: 'pappai.permission_denied'}});
  const access = {mcpLease: 'M', mcp: [{node: 'A'}, {node: 'B'}], pappai: true};
  const error = await w.sessions.create({lease: 'L', settings: {}, access, strict: true}).catch(e => e);
  assert.equal(error.code, 'mcp_unavailable');
  assert.deepEqual(error.data.mcp.map(m => [m.node, m.code]), [['B', 'pappai.permission_denied']]);
  assert.deepEqual([w.index.list({}).rows.length, w.files()], [0, 0]);
  const made = await w.sessions.create({lease: 'L', settings: {}, access});
  assert.deepEqual(made.mcp.map(m => [m.node, m.ok]), [['A', true], ['B', false]]);
  await w.run(made.session, 'x', {access});
  const names = () => w.provider.requests.at(-1).tools.map(x => x.name).filter(n => n?.startsWith('mcp__'));
  assert.deepEqual(names().sort(), ['mcp__a', 'mcp__pappai']);
  // Another list of connections from the next turn on; the names of the old ones stay.
  await w.run(made.session, 'y', {access: {...access, mcpLease: 'M2', mcp: [{node: 'C'}, {node: 'A'}], pappai: false}});
  assert.deepEqual(names().sort(), ['mcp__a', 'mcp__c']);
});

test('an idle session is put away and comes back', async t => {
  const w = await world(t, {idleMs: 150});
  const s = await w.create();
  await w.run(s, 'a');
  await sleep(500);
  assert.equal(w.sessions.loaded, 0);
  assert.equal((await w.run(s, 'run echo "[$SESSION]"')).status, 'completed');
  const {turn} = await w.send(s, 'hold');
  await w.holding(); await sleep(400);
  assert.equal(w.sessions.loaded, 1);
  w.held[0]();
  assert.equal((await w.sessions.wait(s, turn)).status, 'completed');
});

test('a fork takes the history up to a turn, the lease and the owner', async t => {
  const w = await world(t);
  const s = await w.create({owner: 'P1', lessor: 'A', title: 'Old', settings: {instructions: 'FIRST RULE'}});
  const one = await w.run(s, 'one');
  await w.run(s, 'two');
  const {session: f} = await w.sessions.fork(w.index.get(s), {turn: one.turn, title: 'New', settings: {instructions: 'SECOND RULE', effort: 'low'}, access: ACCESS});
  const row = w.index.get(f);
  assert.deepEqual([row.owner, row.lessor, row.lease, row.title, row.state.forkedFrom, row.settings.effort, row.state.lastTurn], ['P1', 'A', 'L', 'New', s, 'low', one.turn]);
  assert.equal((await w.run(f, 'three')).output, 're:three');
  const text = JSON.stringify(w.provider.requests.at(-1).input);
  assert.ok(text.includes('FIRST RULE') && text.includes('SECOND RULE') && text.includes('re:one') && !text.includes('re:two'));
  await assert.rejects(w.sessions.fork(w.index.get(s), {turn: 'nope', access: ACCESS}), {code: 'agent.turn_not_found'});
  // Codex keeps the file of the source as long as the fork reads it.
  await w.sessions.delete(w.index.get(s));
  assert.equal(w.index.get(s), null);
  assert.equal((await w.run(f, 'four')).output, 're:four');
  await w.sessions.delete(w.index.get(f));
  assert.equal(w.files(), 0);
});

test('deleting in a turn ends the turn and leaves nothing', async t => {
  const w = await world(t);
  const s = await w.create();
  const {turn} = await w.send(s, 'hold');
  await w.holding();
  const path = w.index.get(s).state.path;
  assert.ok(existsSync(path));
  await w.sessions.delete(w.index.get(s));
  assert.deepEqual([w.index.get(s), existsSync(path), w.sessions.loaded], [null, false, 0]);
  assert.deepEqual(w.events.slice(-3).map(e => [e.name, e.status ?? e.change]), [['session.turn', 'interrupted'], ['session.turn.output', 'interrupted'], ['sessions.changed', 'deleted']]);
  assert.equal(w.events.at(-3).turn, turn);
});

test('one task leaves nothing behind and announces nothing', async t => {
  const w = await world(t);
  const files = w.files();
  assert.deepEqual(await w.sessions.execute({input: 'q', lease: 'L', settings: {instructions: 'RULE'}, access: ACCESS}), {output: 're:q'});
  assert.deepEqual([w.files(), w.index.list({}).rows.length, w.events, w.sessions.loaded], [files, 0, [], 0]);
  const ran = await w.sessions.execute({input: 'run echo "[$SESSION]"', lease: 'L', settings: {}, access: ACCESS});
  assert.equal(ran.output, 'ran');
  await assert.rejects(w.sessions.execute({input: 'long', lease: 'L', settings: {}, access: ACCESS}), {code: 'agent.input_too_large'});
  await assert.rejects(w.sessions.execute({input: 'fail', lease: 'L', settings: {}, access: ACCESS}), {code: 'agent.turn_failed', message: 'bad thing'});
});

test('a result schema reaches the model and the result is data', async t => {
  const w = await world(t, {answer: body => body.text?.format ? {text: '{"n": 5}'} : null});
  const resultSchema = {type: 'object', properties: {n: {type: 'integer'}}, required: ['n'], additionalProperties: false};
  assert.deepEqual(await w.sessions.execute({input: 'q', lease: 'L', settings: {}, access: ACCESS, resultSchema}), {output: {n: 5}});
  assert.deepEqual(w.provider.requests[0].text.format.schema, resultSchema);
});

test('a caller that leaves stops its task', async t => {
  const w = await world(t);
  const abort = new AbortController();
  const task = w.sessions.execute({input: 'hold', lease: 'L', settings: {}, access: ACCESS, signal: abort.signal}).catch(e => e.code);
  await w.holding();
  abort.abort();
  assert.equal(await task, 'agent.turn_failed');
  assert.equal(w.sessions.loaded, 0);
});

test('a run gives the turn back after its time, and the turn goes on', async t => {
  const w = await world(t);
  const s = await w.create();
  const r = await w.run(s, 'hold', {timeoutMs: 100});
  assert.equal(r.status, 'working');
  await w.holding(); w.held[0]();
  assert.equal((await w.sessions.wait(s, r.turn)).output, 're:hold');
});

test('a summary is written beside the session, also while a turn runs', async t => {
  const w = await world(t, {answer: (_, last) => /Write a summary/.test(last) ? {text: 'SUMMARY'} : null});
  const s = await w.create();
  await w.run(s, 'one');
  const {turn} = await w.send(s, 'hold');
  await w.holding();
  // The news of the turn itself comes a little later.
  await new Promise(r => setTimeout(r, 300));
  const events = w.events.length;
  assert.equal(await w.sessions.handoff(w.index.get(s)), 'SUMMARY');
  assert.match(JSON.stringify(w.provider.requests.at(-1).input), /re:one/);
  assert.deepEqual([w.events.length, w.index.list({}).rows.length], [events, 1]);
  w.held[0]();
  await w.sessions.wait(s, turn);
  assert.equal((await w.server.rpc('thread/items/list', {threadId: s})).data.length, 4);
});

test('the title and the model change without a turn', async t => {
  const w = await world(t);
  const s = await w.create();
  await w.sessions.rename(w.index.get(s), 'Name');
  await w.sessions.set(w.index.get(s), {effort: 'low'});
  assert.deepEqual([w.index.get(s).title, w.index.get(s).settings.effort], ['Name', 'low']);
  assert.deepEqual(w.named('sessions.changed').map(e => e.change), ['created', 'updated', 'updated']);
  await w.run(s, 'x');
  assert.equal(w.provider.requests.at(-1).reasoning.effort, 'low');
});

const offer = (id, more) => ({id, efforts: ['low', 'medium'], defaultEffort: 'medium', isDefault: false, ...more});
test('a model that the account does not have is replaced for the turn and comes back with the account', async t => {
  let list = [offer('gpt-5.4', {isDefault: true}), offer('gpt-5.4-mini')];
  const w = await world(t, {models: async () => list}), asked = () => { const {model, reasoning} = w.provider.requests.at(-1); return [model, reasoning?.effort]; };
  const s = await w.create({settings: {model: 'gone', effort: 'xhigh'}});
  const first = await w.send(s, 'one');
  assert.match(first.warnings[0], /"gone".*"gpt-5\.4"/);
  await w.sessions.wait(s, first.turn);
  assert.deepEqual(asked(), ['gpt-5.4', 'medium']);
  assert.deepEqual([w.index.get(s).settings, w.index.get(s).state.usedModel], [{model: 'gone', effort: 'xhigh'}, 'gpt-5.4']);
  // Told once.
  const second = await w.send(s, 'two');
  assert.equal(second.warnings, undefined);
  await w.sessions.wait(s, second.turn);
  list = [...list, offer('gone', {efforts: ['xhigh']})];
  w.sessions.accountChanged();
  await w.run(s, 'three');
  assert.deepEqual([...asked(), w.index.get(s).state.usedModel], ['gone', 'xhigh', undefined]);
});

test('a session without a choice leaves the default of the last account', async t => {
  let list = [offer('gpt-5.4', {isDefault: true})];
  const w = await world(t, {models: async () => list}), s = await w.create();
  await w.run(s, 'one');
  assert.equal(w.provider.requests.at(-1).model, 'gpt-5.4');
  list = [offer('gpt-5.4-mini', {isDefault: true})];
  w.sessions.accountChanged();
  const {turn, warnings} = await w.send(s, 'two');
  await w.sessions.wait(s, turn);
  assert.equal(w.provider.requests.at(-1).model, 'gpt-5.4-mini');
  assert.match(warnings[0], /"gpt-5\.4".*"gpt-5\.4-mini"/);
  const back = once(w.server, 'back');
  process.kill(w.server.pid, 'SIGKILL');
  await back;
  assert.equal((await w.send(s, 'three')).warnings, undefined);
  await until(() => w.provider.requests.length === 3);
  assert.deepEqual([w.provider.requests.at(-1).model, w.index.get(s).settings], ['gpt-5.4-mini', {}]);
});

test('a listed model that Codex refuses is replaced from the next turn on', async t => {
  const w = await world(t, {models: async () => [offer('gpt-5.4', {isDefault: true}), offer('gpt-5.4-mini')],
    answer: body => body.model === 'gpt-5.4-mini' ? {status: 404, message: 'no such model', code: 'model_not_found'} : null});
  const s = await w.create({settings: {model: 'gpt-5.4-mini'}}), failed = await w.run(s, 'x');
  assert.equal(failed.status, 'failed');
  assert.match(failed.error, /no such model.*Send the message again/s);
  assert.deepEqual([(await w.run(s, 'y')).output, w.provider.requests.at(-1).model], ['re:y', 'gpt-5.4']);
});

test('without a list, or without a default in it, the chosen model stays', async t => {
  for (const models of [async () => { throw new Error('offline'); }, async () => [], async () => [offer('other')]]) {
    const w = await world(t, {models}), s = await w.create({settings: {model: 'gpt-5.4-mini'}});
    await w.run(s, 'x');
    assert.equal(w.provider.requests.at(-1).model, 'gpt-5.4-mini');
  }
});

test('a compaction and a summary work without the chosen model too', async t => {
  const w = await world(t, {models: async () => [offer('gpt-5.4', {isDefault: true})]}), s = await w.create();
  await w.run(s, 'x');
  await w.sessions.set(w.index.get(s), {model: 'gpt-5.4-mini'});
  await w.sessions.handoff(w.index.get(s));
  assert.equal(w.provider.requests.at(-1).model, 'gpt-5.4');
  const {turn} = await w.sessions.compact(w.index.get(s), {access: ACCESS});
  await w.sessions.wait(s, turn);
  assert.equal(w.provider.requests.at(-1).model, 'gpt-5.4');
});

test('a session without a choice takes the model of the account in use at every turn', async t => {
  const list = [offer('gpt-5.4', {isDefault: true}), offer('gpt-5.4-mini'), offer('gpt-5.5', {efforts: ['high'], defaultEffort: 'high'})];
  let account = {model: 'gpt-5.4-mini', effort: 'low'};
  const w = await world(t, {models: async () => list, defaults: () => account}), s = await w.create(), used = async () => { const {turn, warnings} = await w.send(s, 'x'); await w.sessions.wait(s, turn); const {model, reasoning} = w.provider.requests.at(-1); return [model, reasoning?.effort, warnings]; };
  assert.deepEqual(await used(), ['gpt-5.4-mini', 'low', undefined]);
  account = {model: 'gpt-5.5', effort: 'low'};
  assert.deepEqual(await used(), ['gpt-5.5', 'high', undefined]);
  account = {model: 'gpt-5.4-mini'};
  assert.deepEqual(await used(), ['gpt-5.4-mini', 'medium', undefined]);
  // An account without a model leaves none of another one behind.
  account = {};
  assert.deepEqual(await used(), ['gpt-5.4', 'medium', undefined]);
  assert.deepEqual(w.index.get(s).settings, {});
});

test('the model of a session goes before that of the account, which goes before the default', async t => {
  let list = [offer('gpt-5.4', {isDefault: true}), offer('gpt-5.4-mini'), offer('gpt-5.5')], account = {model: 'gpt-5.4-mini', effort: 'low'};
  const w = await world(t, {models: async () => list, defaults: () => account}), s = await w.create({settings: {model: 'gpt-5.5', effort: 'medium'}});
  const used = async () => { const r = await w.run(s, 'x'), {model, reasoning} = w.provider.requests.at(-1); assert.equal(r.model, model); return [model, reasoning?.effort]; };
  assert.deepEqual(await used(), ['gpt-5.5', 'medium']);
  list = list.slice(0, 2); w.sessions.accountChanged();
  assert.deepEqual(await used(), ['gpt-5.4-mini', 'medium']);
  list = list.slice(0, 1); w.sessions.accountChanged();
  assert.deepEqual(await used(), ['gpt-5.4', 'medium']);
  list = [...list, offer('gpt-5.5')]; w.sessions.accountChanged();
  assert.deepEqual(await used(), ['gpt-5.5', 'medium']);
});

test('where there is no default the missing model of the account is named, and nobody is asked', async t => {
  const w = await world(t, {models: async () => [offer('other')], defaults: () => ({model: 'gone'})}), s = await w.create();
  await assert.rejects(w.send(s, 'x'), {code: 'model_not_found', message: /"gone"/});
  await assert.rejects(w.sessions.execute({input: 'x', settings: {}, access: ACCESS}), {code: 'model_not_found'});
  assert.equal(w.provider.requests.length, 0);
});

test('the result of a turn names its model, and so does its state later', async t => {
  const w = await world(t), s = await w.create({settings: {model: 'gpt-5.4-mini'}}), done = await w.run(s, 'x');
  assert.equal(done.model, 'gpt-5.4-mini');
  assert.equal(w.named('session.turn.output')[0].model, 'gpt-5.4-mini');
  const failed = await w.run(s, 'fail');
  assert.deepEqual([failed.status, failed.model], ['failed', 'gpt-5.4-mini']);
  const reads = createReads({server: w.server, index: w.index});
  assert.equal((await reads.turn(w.index.get(s), done.turn)).model, 'gpt-5.4-mini');
  w.index.update(s, {state: {...w.index.get(s).state, models: Object.fromEntries(Array.from({length: 100}, (_, i) => [`t${i}`, 'm']))}});
  const {turn} = await w.run(s, 'y'), {models} = w.index.get(s).state;
  assert.deepEqual([Object.keys(models).length, models[turn], 't0' in models], [100, 'gpt-5.4-mini', false]);
});

// ---- What happens at the same moment

test('a switch of the account ends the turns and answers everybody', async t => {
  const w = await world(t);
  const s = await w.create(), {turn} = await w.send(s, 'hold');
  await w.holding();
  const run = w.sessions.wait(s, turn), task = w.sessions.execute({input: 'hold', settings: {}, access: ACCESS});
  task.catch(() => {});
  await w.holding(2);
  await w.sessions.stop({finish: true});
  assert.deepEqual(await run, {turn, status: 'failed', error: 'the app restarted'});
  await assert.rejects(task, {code: 'agent.turn_failed'});
  assert.deepEqual([w.named('session.turn', s).filter(e => e.state === 'ended').length, w.index.get(s).turn], [1, null]);
  await assert.rejects(w.send(s, 'x'), {code: 'account_unavailable'});
});

test('a stopped APP leaves its turns for the next start, which announces their end', async t => {
  const w = await world(t);
  const s = await w.create(), {turn} = await w.send(s, 'hold');
  await w.holding();
  await w.sessions.stop();
  assert.deepEqual([w.index.get(s).turn, w.named('session.turn', s).filter(e => e.state === 'ended')], [turn, []]);
});

test('a lease that is closed or suspended stops a task without a session', async t => {
  const w = await world(t);
  for (const [name, code] of [['leaseClosed', 'lease_revoked'], ['leaseSuspended', 'lease_suspended']]) {
    const n = w.held.length, task = w.sessions.execute({input: 'hold', lease: 'L', settings: {}, access: ACCESS});
    task.catch(() => {});
    const other = w.sessions.execute({input: 'hold other', lease: 'L2', settings: {}, access: ACCESS});
    await w.holding(n + 2);
    await w.sessions[name]('L');
    await assert.rejects(task, {code}, name);
    w.held.forEach(go => go());
    assert.deepEqual(await other, {output: 're:hold other'});
  }
  assert.equal(w.sessions.loaded, 0);
});

test('a turn that is just starting can be stopped', async t => {
  const w = await world(t);
  const s = await w.create();
  for (const stop of [() => w.sessions.interrupt({session: s}), () => w.sessions.leaseSuspended('L')]) for (const ms of [0, 5, 20]) {
    const sent = w.send(s, 'hold');
    await sleep(ms);
    await stop();
    const {turn} = await sent;
    const ended = await Promise.race([w.sessions.wait(s, turn), sleep(1500).then(() => ({status: 'still working'}))]);
    assert.equal(ended.status, 'interrupted', `${ms} ms`);
  }
  assert.equal((await w.run(s, 'x')).output, 're:x');
});

test('a session whose lease is closed while it is made does not stay', async t => {
  const w = await world(t);
  const rpc = w.server.rpc.bind(w.server);
  const closing = method => { w.leases.L = undefined; w.server.rpc = async (m, p) => { const r = await rpc(m, p); if (m === method) w.leases.L = 'gone'; return r; }; };
  const source = await w.create();
  closing('thread/start');
  await assert.rejects(w.create(), {code: 'lease_revoked'});
  closing('thread/fork');
  await assert.rejects(w.sessions.fork(w.index.get(source), {access: ACCESS}), {code: 'lease_revoked'});
  assert.deepEqual([w.index.list({}).rows.map(r => r.session), w.sessions.loaded], [[source], 1]);
});

test('a fork without a finished turn has the instructions', async t => {
  const w = await world(t);
  const s = await w.create({settings: {instructions: 'MARK_ONE'}});
  const seen = async (settings = {}) => { const {session} = await w.sessions.fork(w.index.get(s), {access: ACCESS, settings}); await w.run(session, 'x'); return JSON.stringify(w.provider.requests.at(-1).input); };
  const empty = await seen({instructions: 'MARK_TWO'});
  assert.ok(empty.includes('You work in pappai') && empty.includes('MARK_ONE'));
  assert.equal(empty.split('MARK_TWO').length, 2);
  await w.send(s, 'hold');
  await w.holding();
  assert.ok((await seen()).includes('MARK_ONE'));
});

test('a task without a lease is not told of tools that it does not have', async t => {
  const w = await world(t);
  await w.sessions.execute({input: 'x', settings: {}, access: {...ACCESS, pappai: true}});
  assert.ok(!JSON.stringify(w.provider.requests.at(-1).input).includes('`pappai` tools'));
});

test('an input that Codex does not take is named', async t => {
  const w = await world(t), a = await w.create();
  await assert.rejects(w.send(a, 'x'.repeat(2 ** 20 + 1)), {code: 'agent.input_too_large'});
  await w.send(a, 'x'.repeat(2 ** 20));
});

// ---- Images

const DRAWS = {...ACCESS, imagegen: true};
const drawing = (body, last) => { const text = JSON.parse(last).content?.at(-1).text ?? ''; return text === 'draw' ? {call: {name: 'imagegen', namespace: 'mcp__images', args: {prompt: 'P', out: '/w/a.png'}}} : null; };
const offered = request => request.tools.some(x => x.name === 'mcp__images');

test('an agent draws with the lease of its session and sees only the path and the size', async t => {
  const drawn = [], w = await world(t, {answer: drawing, draw: async (lease, args) => { drawn.push([lease, args]); return {path: args.out, width: 3, height: 2, bytes: 9}; }});
  const s = await w.create({access: DRAWS});
  assert.equal((await w.run(s, 'draw', {access: DRAWS})).output, 'ran');
  assert.deepEqual(drawn, [['L', {prompt: 'P', out: '/w/a.png'}]]);
  const answer = JSON.stringify(w.provider.requests.at(-1).input.at(-1));
  assert.ok(answer.includes('/w/a.png') && /width/.test(answer) && !/base64/.test(answer), answer);
});

test('the switch for images counts from the next turn, both ways', async t => {
  const w = await world(t, {draw: async () => ({})});
  const s = await w.create();
  const seen = [];
  for (const access of [ACCESS, DRAWS, {...ACCESS, imagegen: false}, DRAWS]) { await w.run(s, 'x', {access}); seen.push(offered(w.provider.requests.at(-1))); }
  assert.deepEqual(seen, [false, true, false, true]);
});

test('without a lease there is nothing to draw into', async t => {
  const w = await world(t, {draw: async () => ({})});
  const s = await w.create({access: DRAWS});
  await w.run(s, 'x', {access: DRAWS});
  await w.sessions.handoff(w.index.get(s));
  const task = async lease => { await w.sessions.execute({input: 'x', lease, settings: {}, access: DRAWS}); return offered(w.provider.requests.at(-1)); };
  assert.deepEqual([offered(w.provider.requests.at(-1)), await task(null), await task('L')], [false, false, true]);
});

test('an interrupted turn stops its image', async t => {
  let started, stopped;
  const drawingNow = new Promise(r => { started = r; }), gone = new Promise(r => { stopped = r; });
  const w = await world(t, {answer: drawing, draw: (lease, args, signal) => new Promise((_, reject) => { signal.addEventListener('abort', () => { stopped(); reject(new Error('x')); }); started(); })});
  const s = await w.create({access: DRAWS});
  await w.send(s, 'draw', {access: DRAWS});
  await drawingNow;
  await w.sessions.interrupt({session: s});
  await gone;
});

test('an image takes one of the turns of the account', async t => {
  const w = await world(t, {limits: {maxActiveTurns: 1}});
  const s = await w.create(), release = w.sessions.slot();
  assert.throws(() => w.sessions.slot(), {code: 'agent.busy'});
  await assert.rejects(w.send(s, 'x'), {code: 'agent.busy'});
  release(); release();
  await w.send(s, 'hold');
  assert.throws(() => w.sessions.slot(), {code: 'agent.busy'});
  await w.holding(); w.held[0]();
});

// ---- Sessions without a lease

const outputs = w => JSON.stringify(w.provider.requests.at(-1).input.filter(i => i.type.endsWith('_output')).at(-1).output);

test('an unbound session works with what each window lends, in the folder of that window', async t => {
  const w = await world(t), s = await w.create({lease: null, lent: 'A', settings: {cwd: '/tmp'}});
  assert.deepEqual([w.index.get(s).lease, w.index.get(s).lessor], [null, null]);
  await w.run(s, 'run echo "<$LEASE $PWD>"; (sleep 987 &)');
  assert.ok(outputs(w).includes('<A /tmp>'));
  await w.sessions.takeBack(s);
  for (const work of [() => w.send(s, 'x'), () => w.sessions.attach({session: s}, ACCESS), () => w.sessions.compact({session: s}, {access: ACCESS}), () => w.sessions.fork({session: s}, {access: ACCESS})]) await assert.rejects(work(), {code: 'lease_required'});
  await w.sessions.lend(s, 'B', {cwd: '/var'});
  await w.run(s, 'run echo "<$LEASE $PWD>"; ps -o args | grep -c "[s]leep 987"');
  assert.match(outputs(w), /<B \/var>\\n0/);
  assert.ok(JSON.stringify(w.provider.requests.at(-1).input).includes('<A /tmp>'), 'the history stays');
  assert.equal(w.index.get(s).settings.cwd, '/var');
});

test('an unbound session is in one window at a time', async t => {
  const w = await world(t), s = await w.create({lease: null, lent: 'A'});
  await w.sessions.lend(s, 'A');
  await assert.rejects(w.sessions.lend(s, 'B', {cwd: '/var'}), {code: 'agent.session_in_use'});
  assert.equal(w.index.get(s).settings.cwd, undefined);
  assert.equal((await w.run(s, 'x')).status, 'completed');
  await assert.rejects(w.sessions.lend(await w.create(), 'B'), {code: 'invalid_input'});
  await assert.rejects(w.sessions.lend('none', 'B'), {code: 'agent.session_not_found'});
});

test('taking the lease back ends the turn and its processes', async t => {
  const w = await world(t), s = await w.create({lease: null, lent: 'A'});
  const detach = await w.sessions.attach({session: s}, ACCESS), {turn} = await w.send(s, 'run sleep 988; echo never');
  await sleep(1000);
  const end = w.sessions.wait(s, turn);
  await w.sessions.takeBack(s);
  detach();
  assert.equal((await end).status, 'interrupted');
  assert.deepEqual([w.sessions.loaded, w.index.get(s).turn], [0, null]);
  await w.sessions.lend(s, 'B');
  const next = await w.run(s, 'run echo "<$LEASE>"; ps -o args | grep -c "[s]leep 988"');
  assert.equal(next.status, 'completed');
  assert.match(outputs(w), /<B>\\n0/);
});

test('a copy of an unbound session is unbound and works in the same window', async t => {
  const w = await world(t), s = await w.create({lease: null, lent: 'A'});
  await w.run(s, 'x');
  const {session} = await w.sessions.fork({session: s}, {access: ACCESS});
  assert.equal(w.index.get(session).lease, null);
  assert.equal((await w.run(session, 'run echo "<$LEASE>"')).status, 'completed');
  assert.ok(outputs(w).includes('<A>'));
});

test('unbound sessions that nobody used for long are deleted, the others stay', async t => {
  const w = await world(t), day = 864e5, make = async (fields, age) => { const s = await w.create(fields); w.index.update(s, {updatedAt: Date.now() - age * day}); return s; };
  const unbound = {lease: null, lent: 'A'};
  const old = await make(unbound, 31), open = await make(unbound, 31), recent = await make(unbound, 29), bound = await make({}, 99);
  for (const s of [old, recent]) await w.sessions.takeBack(s);
  await w.sessions.sweepUnbound(30);
  assert.deepEqual([old, open, recent, bound].map(s => w.index.get(s) !== null), [false, true, true, true]);
});

test('a window that opens while the last one closes keeps what it lends', async t => {
  const w = await world(t), s = await w.create({lease: null, lent: 'A'});
  await w.send(s, 'run sleep 986');
  const closed = w.sessions.takeBack(s), opened = w.sessions.lend(s, 'A');
  await Promise.all([closed, opened]);
  assert.equal((await w.run(s, 'x')).status, 'completed');
});

test('an unused session that is opened just now is not deleted', async t => {
  const w = await world(t), s = await w.create({lease: null, lent: 'A'});
  await w.sessions.takeBack(s);
  const opened = w.sessions.lend(s, 'B');
  await null;
  const swept = w.sessions.sweepUnbound(-1);
  await Promise.all([opened, swept]);
  assert.ok(w.index.get(s));
});

test('a compaction is a turn that is named at once, and nothing follows it', async t => {
  const w = await world(t), s = await w.create();
  await w.run(s, 'hello');
  const {turn} = await w.sessions.compact({session: s}, {access: ACCESS});
  assert.deepEqual(w.named('session.turn', s).at(-1), {owner: null, name: 'session.turn', session: s, turn, state: 'working'});
  await assert.rejects(w.send(s, 'x', {turn: 'new'}), {code: 'agent.busy', data: {turn}});
  assert.equal((await w.sessions.wait(s, turn)).status, 'completed');
  await sleep(200);
  assert.deepEqual([w.index.get(s).turn, w.named('session.turn', s).length], [null, 4]);
  assert.equal((await w.run(s, 'again')).output, 're:again');
});

test('while a turn runs a session cannot be compacted', async t => {
  const w = await world(t), s = await w.create();
  const {turn} = await w.send(s, 'hold');
  await w.holding();
  await assert.rejects(w.sessions.compact({session: s}, {access: ACCESS}), {code: 'agent.busy', data: {turn}});
  w.held.shift()();
  await w.sessions.wait(s, turn);
});

test('the use of the context is known while a turn still runs', async t => {
  const w = await world(t), s = await w.create();
  assert.equal(w.sessions.usage(s), null);
  await w.send(s, 'run sleep 1');
  while (!w.sessions.usage(s)) await sleep(5);
  assert.ok(w.index.get(s).turn);
  assert.equal(typeof w.sessions.usage(s).tokens, 'number');
});
