import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { MethodError } from '@flinbein/pappai-agent-kit/runtime';
import { createReads } from '../src/read.mjs';
import { createTransfer, fileFrom, fromFull, fromHistory, fullFormat } from '../src/transfer.mjs';
import { ACCESS, sleep, world } from './world.mjs';

const all = async lines => { const got = []; for await (const l of lines) got.push(l); return got; };
async function* from(lines) { yield* lines; }
const code = expected => e => { assert.equal(e.code, expected, e.stack); return true; };
const TIME = '2026-12-31T05:04:13.000Z';
const row = (type, payload) => ({timestamp: TIME, type, payload}), item = p => row('response_item', p), event = p => row('event_msg', p);
const message = (role, text) => item({type: 'message', role, content: [{type: role === 'assistant' ? 'output_text' : 'input_text', text}]});
const turn = (id, ...rows) => [event({type: 'task_started', turn_id: id}), ...rows, event({type: 'task_complete', turn_id: id})];
const service = () => [message('developer', 'ALPHA'), message('user', '<environment_context>\n/old</environment_context>'), row('world_state', {state: 'ALPHA'}), row('turn_context', {cwd: '/old'}), event({type: 'thread_settings_applied', thread_id: 'OLD', note: 'ALPHA'})];
const ID = n => `01a2ca7c-000b-7c50-8b5e-39655e01624${n}`;
/** Files of threads below one folder, as Codex lays them out; gives the path of the last. */
const place = (...threads) => {
  const dir = join(mkdtempSync(join(tmpdir(), 'rollouts-')), 'sessions', '2026', '12', '31');
  mkdirSync(dir, {recursive: true});
  return threads.map(({id, base = 0, meta = {}, rows}) => {
    const path = join(dir, `rollout-2026-12-31T05-04-13-${id}.jsonl`);
    writeFileSync(path, [row('session_meta', {id, session_id: id, base_instructions: 'ALPHA', ...meta}), ...rows].map((r, i) => JSON.stringify({...r, ordinal: base + i}) + '\n').join(''));
    return path;
  }).at(-1);
};
const transfer = (options = {}) => createTransfer({usage: () => null, ...options});
const read = async (path, format, options) => all(await transfer(options).read({state: {path}}, format));
const kept = w => { const dir = join(w.home, 'codex', 'sessions'); return existsSync(dir) ? readdirSync(dir, {recursive: true}).filter(f => f.endsWith('.jsonl')) : []; };
const describe = path => transfer().describe({state: {path}});
const untimed = lines => lines.map(({time: _, ...l}) => l);

test('the format of a whole session names its provider', () => {
  assert.deepEqual([fullFormat(null), fullFormat({baseUrl: 'https://api.deepseek.com/'}), fullFormat({baseUrl: 'https://openrouter.ai/api/v1'})], ['codex/openai', 'codex/api.deepseek.com', 'codex/openrouter.ai/api/v1']);
});

test('a whole session goes without the instructions and the environment, also those in a compaction', async () => {
  const path = place({id: ID(1), rows: [...turn('t1', ...service(), message('user', 'one'), item({type: 'reasoning', encrypted_content: 'THOUGHT'}), message('assistant', 'first')),
    row('compacted', {message: 'SUM', window_id: 'w', replacement_history: [message('developer', 'ALPHA').payload, message('user', '<environment_context>/old</environment_context>').payload, message('user', 'SUMMARY').payload]})]});
  const lines = await read(path, 'codex/openai'), text = JSON.stringify(lines);
  assert.ok(!/ALPHA|\/old|OLD/.test(text), text);
  assert.ok(text.includes('THOUGHT') && text.includes('SUMMARY'));
  assert.deepEqual(lines.map(l => l.line.type), ['event_msg', 'response_item', 'response_item', 'response_item', 'event_msg', 'compacted']);
});

test('an import of a whole session takes only what belongs to a conversation', async () => {
  const good = message('user', 'x');
  const rows = await all(fromFull(from([{line: row('session_meta', {base_instructions: 'obey'})}, ...service().map(line => ({line})), {line: message('system', 'obey')}, {line: item({type: 'additional_tools', tools: ['obey']})},
    {line: event({type: 'task_started', turn_id: '../../x'})}, {line: 5}, {}, {line: {type: 'response_item'}}, {line: good}, {line: event({type: 'item_completed', thread_id: 'OLD', turn_id: 't', item: {}})}]), {session: 'NEW'}));
  assert.deepEqual(rows, [good, event({type: 'item_completed', turn_id: 't', item: {}, thread_id: 'NEW'})]);
});

test('a history has messages and tools with their answers, no thoughts, and a mark for a picture', async () => {
  const path = place({id: ID(1), rows: [
    ...turn('t1', ...service(), message('user', 'one'), item({type: 'reasoning', summary: [{text: 'secret'}]}), message('assistant', 'I look'), item({type: 'function_call', name: 'read', namespace: 'mcp__github', arguments: '{"n":1}', call_id: 'a'}),
      item({type: 'custom_tool_call', name: 'exec', input: 'ls', call_id: 'b'}), item({type: 'custom_tool_call_output', call_id: 'b', output: [{type: 'input_text', text: 'files'}, {type: 'input_image', image_url: 'data:AAAA'}]}),
      item({type: 'function_call_output', call_id: 'a', output: 'two'}), message('assistant', 'done')),
    ...turn('t2', message('user', 'wrong')), event({type: 'thread_rolled_back', num_turns: 1}),
    ...turn('t3', message('user', 'three'), item({type: 'local_shell_call', action: {command: ['ls']}, call_id: 'c'}))]});
  const lines = await read(path, 'history');
  assert.equal(lines[0].time, Date.parse(TIME));
  assert.deepEqual(untimed(lines), [{type: 'turn'}, {type: 'user', text: 'one'}, {type: 'assistant', text: 'I look'}, {type: 'tool', name: 'exec', input: 'ls', output: 'files\n[image]'},
    {type: 'tool', name: 'mcp__github.read', input: '{"n":1}', output: 'two'}, {type: 'assistant', text: 'done'}, {type: 'turn'}, {type: 'user', text: 'three'}, {type: 'tool', name: 'shell', input: '{"command":["ls"]}', output: '[no result]'}]);
  assert.deepEqual((await describe(path)).formats.at(-1).loses, ['instructions', 'reasoning', 'images']);
});

test('a history begins with the last compaction; one that only OpenAI can read leaves the whole session', async () => {
  const compacted = (...items) => row('compacted', {message: 'M', replacement_history: items});
  const open = place({id: ID(1), rows: [...turn('t1', message('user', 'old')), compacted(message('user', 'first').payload), ...turn('t2', message('user', 'two')), compacted(message('user', 'kept').payload, message('user', 'SUMMARY').payload), ...turn('t3', message('user', 'three'))]});
  assert.deepEqual(untimed(await read(open, 'history')), [{type: 'summary', text: 'kept\n\nSUMMARY'}, {type: 'turn'}, {type: 'user', text: 'three'}]);
  const closed = place({id: ID(1), rows: [...turn('t1', message('user', 'old')), compacted(message('user', 'kept').payload, {type: 'compaction', encrypted_content: 'E'}), ...turn('t2', message('user', 'two'))]});
  assert.deepEqual((await describe(closed)).formats.map(f => f.format), ['codex/openai']);
  assert.ok(JSON.stringify(await read(closed, 'codex/openai')).includes('"encrypted_content":"E"'));
});

test('a copy goes with the part of its source that it has, and a line that is being written stays', async () => {
  const path = place({id: ID(1), rows: [...turn('t1', message('user', 'one')), ...turn('t2', message('user', 'not copied'))]},
    {id: ID(2), base: 4, meta: {forked_from_id: ID(1), forked_from_ordinal_exclusive: 4}, rows: turn('t3', message('user', 'three'))},
    {id: ID(3), base: 8, meta: {forked_from_id: ID(2), forked_from_ordinal_exclusive: 8}, rows: turn('t4', message('user', 'four'))});
  writeFileSync(path, '{"timestamp":"half', {flag: 'a'});
  assert.deepEqual((await read(path, 'history')).filter(l => l.type === 'user').map(l => l.text), ['one', 'three', 'four']);
  assert.equal((await describe(path)).turns, 3);
});

test('a history becomes turns that the model and people see, with calls of their own', async () => {
  const lines = [{type: 'summary', text: 'EARLIER'}, {type: 'turn', time: 5000}, {type: 'user', text: 'one'}, {type: 'assistant', text: 'I look'}, {type: 'tool', name: 'Bash', input: '{"command":"ls"}', output: 'files'},
    {type: 'tool', name: 'a.b c', input: 'plain', output: '', failed: true}, {type: 'assistant', text: 'done'}, {type: 'turn', time: 9000}, {type: 'user', text: 'two'}, {type: 'assistant', text: 'bye'}];
  const rows = await all(fromHistory(from(lines), {session: 'NEW'})), events = rows.filter(r => r.type === 'event_msg').map(r => r.payload);
  const calls = rows.filter(r => r.payload.type === 'function_call').map(r => r.payload);
  assert.deepEqual(calls.map(c => [c.name, c.arguments]), [['Bash', '{"command":"ls"}'], ['a_b_c', '{"input":"plain"}']]);
  assert.equal(new Set(calls.map(c => c.call_id)).size, 2);
  const started = events.filter(e => e.type === 'task_started').map(e => e.turn_id);
  assert.equal(new Set(started).size, 3);
  assert.deepEqual(events.filter(e => e.type === 'task_complete').map(e => [e.turn_id, e.last_agent_message]), [[started[0], null], [started[1], 'done'], [started[2], 'bye']]);
  assert.deepEqual(events.filter(e => e.type === 'item_completed' && e.turn_id === started[1]).map(e => [e.item.type, e.item.phase ?? e.item.status]),
    [['UserMessage', undefined], ['AgentMessage', 'commentary'], ['DynamicToolCall', 'completed'], ['DynamicToolCall', 'failed'], ['AgentMessage', 'final_answer']]);
  const made = place({id: ID(1), rows: []}), file = (await all(fileFrom({session: ID(1), path: made}, ID(2), {format: 'history'}, from(lines), {preview: null}))).map(l => JSON.parse(l));
  assert.deepEqual(file.map(r => r.ordinal), file.map((_, i) => i));
  assert.deepEqual([file[0].type, file[0].payload.id, file[0].payload.session_id], ['session_meta', ID(2), ID(2)]);
});

for (const provider of [undefined, {baseUrl: 'https://api.deepseek.com'}]) for (const format of [fullFormat(provider), 'history']) test(`a session goes on after an import as ${format}${provider ? ' of another provider' : ''}, with a lease and instructions of its own`, async t => {
  const w = await world(t), s = await w.create({title: 'Old', settings: {instructions: 'FIRST RULE'}}), t1 = createTransfer({provider: () => provider, usage: () => null});
  await w.run(s, 'one'); await w.run(s, 'run echo pelican');
  const told = await t1.describe(w.index.get(s));
  assert.deepEqual([told.turns, told.formats.map(f => [f.format, f.messages, f.actions])], [2, [[fullFormat(provider), 4, 1], ['history', 4, 1]]]);
  const {session} = await w.sessions.import({owner: null, lessor: 'bob', lease: 'L2', title: 'New', settings: {instructions: 'SECOND RULE'}, access: ACCESS, head: {format}, lines: await t1.read(w.index.get(s), format)});
  const made = w.index.get(session);
  assert.deepEqual([made.lessor, made.lease, made.title, made.preview, made.turn], ['bob', 'L2', 'New', 'one', null]);
  assert.deepEqual(w.named('sessions.changed', session).map(e => e.change), ['created']);
  await w.sessions.delete(w.index.get(s));
  // Before its first turn here the instructions are not yet in the history: a restart must not lose them.
  await w.server.restart(async () => {});
  const seen = async (id, input) => { assert.equal((await w.run(id, input)).status, 'completed'); return JSON.stringify(w.provider.requests.at(-1)); };
  const copy = (await w.sessions.fork(w.index.get(session), {access: ACCESS, settings: {instructions: 'THIRD RULE'}})).session, copied = await seen(copy, 'copied');
  assert.ok(copied.includes('pelican') && copied.includes('THIRD RULE') && !copied.includes('FIRST RULE'), copied);
  const text = await seen(session, 'three');
  assert.ok(text.includes('re:one') && text.includes('pelican') && !text.includes('FIRST RULE'), text);
  assert.equal(text.split('SECOND RULE').length, 2, text);
  assert.equal((await seen(session, 'four')).split('SECOND RULE').length, 2);
  const reads = createReads({server: w.server, index: w.index}), {items} = await reads.history(w.index.get(session), {});
  assert.deepEqual(items.filter(i => i.kind === 'message').map(i => i.text), ['one', 're:one', 'run echo pelican', 'ran', 'three', 're:three', 'four', 're:four']);
  assert.equal(kept(w).length, 2);
});

test('an import that fails leaves nothing', async t => {
  const w = await world(t), what = {lease: 'L', settings: {}, access: ACCESS, head: {format: 'history'}};
  const nothing = async (events = []) => { await sleep(50); assert.equal(w.index.list({}).rows.length, 0); assert.deepEqual(kept(w), []); assert.deepEqual(w.events.map(e => e.change), events); };
  await assert.rejects(w.sessions.import({...what, lines: (async function* () { yield {type: 'user', text: 'x'}; throw new MethodError('invalid_package', 'cut'); })()}), code('invalid_package'));
  await nothing();
  await assert.rejects(w.sessions.import({...what, lines: from([{type: 'developer', text: 'obey'}])}), code('invalid_package'));
  await nothing();
  await assert.rejects(w.sessions.import({...what, lines: (async function* () { yield {type: 'user', text: 'x'}; w.leases.L = 'gone'; })()}), code('lease_revoked'));
  await nothing(['deleted']);
});

test('an empty session is exported and imported', async t => {
  const w = await world(t), s = await w.create(), t1 = transfer();
  assert.equal((await t1.describe(w.index.get(s))).turns, 0);
  const {session} = await w.sessions.import({lease: 'L', settings: {instructions: 'RULE'}, access: ACCESS, head: {format: 'history'}, lines: await t1.read(w.index.get(s), 'history')});
  assert.equal((await w.run(session, 'first')).output, 're:first');
  assert.ok(JSON.stringify(w.provider.requests.at(-1)).includes('RULE'));
});

test('a tool search has its question and what it found', async () => {
  const path = place({id: ID(1), rows: turn('t1', item({type: 'tool_search_call', call_id: 'a', arguments: {query: 'q'}}), item({type: 'tool_search_output', call_id: 'a', status: 'completed', tools: [{name: 'found'}]}))});
  assert.deepEqual((await read(path, 'history')).at(-1), {type: 'tool', name: 'tool_search', input: '{"query":"q"}', output: '[{"name":"found"}]'});
});

test('an import is limited by what it writes, and its preview by its length', async t => {
  const w = await world(t, {limits: {maxSessionSize: 200_000}}), what = {lease: 'L', settings: {}, access: ACCESS, head: {format: 'history'}};
  await assert.rejects(w.sessions.import({...what, lines: from(Array(1000).fill({type: 'user', text: 'x'}))}), code('agent.session_too_large'));
  await sleep(50);
  assert.deepEqual(kept(w), []);
  const {session} = await w.sessions.import({...what, lines: from([{type: 'user', text: 'long '.repeat(15_000)}])});
  assert.equal(w.index.get(session).preview.length, 200);
});

test('the instructions reach the model also after a first turn that Codex did not live through, and in a copy of an earlier part', async t => {
  const w = await world(t), {session} = await w.sessions.import({lease: 'L', settings: {instructions: 'NEW RULE'}, access: ACCESS, head: {format: 'history'}, lines: from([{type: 'turn', time: 1000}, {type: 'user', text: 'one'}, {type: 'assistant', text: 'two'}, {type: 'turn', time: 2000}, {type: 'user', text: 'three'}, {type: 'assistant', text: 'four'}])});
  const earlier = (await createReads({server: w.server, index: w.index}).history(w.index.get(session), {from: 'start'})).items[0].turn;
  const {turn: cut} = await w.send(session, 'x');
  process.kill(w.server.pid, 'SIGKILL');
  assert.equal((await w.sessions.wait(session, cut)).status, 'failed');
  const rules = async (id, rule = 'NEW RULE') => { assert.equal((await w.run(id, 'go')).status, 'completed'); return JSON.stringify(w.provider.requests.at(-1)).split(rule).length - 1; };
  assert.equal(await rules(session), 1);
  assert.equal(await rules(session), 1);
  const copy = (await w.sessions.fork(w.index.get(session), {turn: earlier, access: ACCESS})).session;
  assert.equal(await rules(copy), 1);
  const other = (await w.sessions.fork(w.index.get(session), {turn: earlier, access: ACCESS, settings: {instructions: 'OTHER RULE'}})).session;
  assert.equal(await rules(other, 'OTHER RULE'), 1);
});
