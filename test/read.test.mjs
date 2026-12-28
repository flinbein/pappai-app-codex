import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { SessionIndex } from '@flinbein/pappai-agent-kit/sessions';
import { toItem } from '../src/history.mjs';
import { createReads } from '../src/read.mjs';
import { codexHome, fakeProvider, once, startServer } from './helpers.mjs';

const shown = (item, turnId = 'T') => { const {id, turn, time, ...rest} = toItem({turnId, item: {id: 'i', completedAtMs: 7, ...item}}) ?? {}; return rest; };

test('what the agent did is shown without its output, what it thought is not shown', () => {
  assert.deepEqual(toItem({turnId: 'T', item: {id: 'i', type: 'userMessage', content: [{type: 'text', text: 'a'}, {type: 'image', url: 'x'}, {type: 'text', text: 'b'}], startedAtMs: 5, completedAtMs: 7}}),
    {id: 'i', turn: 'T', time: 7, status: 'completed', kind: 'message', role: 'user', text: 'a\nb'});
  assert.deepEqual(['final_answer', null, 'commentary'].map(phase => shown({type: 'agentMessage', text: 'x', phase}).final), [true, true, undefined]);
  assert.deepEqual(shown({type: 'commandExecution', command: 'cat secret', aggregatedOutput: 'SECRET', status: 'failed'}), {status: 'failed', kind: 'tool', name: 'exec_command'});
  assert.deepEqual(shown({type: 'mcpToolCall', server: 'github', tool: 'search', arguments: {a: 1}, result: {}, status: 'completed'}), {status: 'completed', kind: 'tool', name: 'github.search'});
  assert.deepEqual(shown({type: 'dynamicToolCall', tool: 't', status: 'inProgress'}), {status: 'inProgress', kind: 'tool', name: 't'});
  assert.deepEqual(shown({type: 'fileChange', status: 'declined', changes: [{path: '/a', kind: {type: 'add'}, diff: 'D'}, {path: '/b', kind: {type: 'delete'}}, {path: '/c', kind: {type: 'update', move_path: null}}]}),
    {status: 'failed', kind: 'tool', name: 'apply_patch', files: [{path: '/a', change: 'added'}, {path: '/b', change: 'deleted'}, {path: '/c', change: 'modified'}]});
  assert.deepEqual([shown({type: 'webSearch', query: 'q'}).name, shown({type: 'contextCompaction'})], ['web_search', {status: 'completed', kind: 'action', name: 'compact'}]);
  for (const type of ['reasoning', 'hookPrompt', 'functionCallOutput', 'somethingNew']) assert.equal(toItem({turnId: 'T', item: {id: 'i', type}}), null, type);
});

async function world(t, answer) {
  const provider = await fakeProvider(t, answer), home = codexHome(provider);
  const server = await startServer(t, {provider, home});
  const index = new SessionIndex(join(home, 'sessions.sqlite'));
  t.after(() => index.close());
  const running = new Map(), usage = new Map();
  const read = createReads({server, index, running: s => running.get(s) ?? [], usage: s => usage.get(s) ?? null});
  const start = async (fields = {}) => {
    const {thread} = await server.rpc('thread/start', {cwd: server.emptyDir, environments: []});
    // As the APP does: without it Codex has no file of the thread yet.
    await server.rpc('thread/name/set', {threadId: thread.id, name: '-'});
    index.add({session: thread.id, lease: 'L', state: {path: thread.path}, ...fields});
    return thread.id;
  };
  const say = async (id, text) => { const done = once(server, 'turn/completed', p => p.threadId === id); await server.rpc('turn/start', {threadId: id, input: [{type: 'text', text}]}); return (await done).turn; };
  return {provider, server, index, read, running, usage, start, say, row: id => index.get(id)};
}
const texts = page => page.items.map(i => i.text);

test('pages in both directions lose nothing and repeat nothing', async t => {
  const w = await world(t, (_, last) => ({text: `re:${JSON.parse(last).content[0].text}`}));
  const id = await w.start();
  for (let n = 1; n <= 4; n++) await w.say(id, `m${n}`);
  const all = ['m1', 're:m1', 'm2', 're:m2', 'm3', 're:m3', 'm4', 're:m4'];
  for (const limit of [1, 3, 8, 50]) {
    const back = [];
    for (let from = 'end'; from; ) { const p = await w.read.history(w.row(id), {from, direction: 'backward', limit}); back.unshift(...texts(p)); from = p.before; }
    assert.deepEqual(back, all, `backward by ${limit}`);
    const forth = [];
    for (let from = 'start', p; ; from = p.after) { p = await w.read.history(w.row(id), {from, limit}); if (!p.items.length) break; forth.push(...texts(p)); }
    assert.deepEqual(forth, all, `forward by ${limit}`);
  }
  // From the middle both ways, and what is new since the last page.
  const last = await w.read.history(w.row(id), {limit: 3}), middle = await w.read.history(w.row(id), {from: last.before, direction: 'backward', limit: 2});
  assert.deepEqual([texts(last), texts(middle)], [all.slice(5), all.slice(3, 5)]);
  assert.deepEqual(texts(await w.read.history(w.row(id), {from: middle.after, limit: 2})), all.slice(5, 7));
  const forward = await w.read.history(w.row(id), {from: 'start', limit: 4});
  assert.deepEqual(texts(await w.read.history(w.row(id), {from: forward.after, direction: 'backward', limit: 2})), all.slice(2, 4));
  assert.deepEqual(texts(await w.read.history(w.row(id), {from: last.after})), []);
  await w.say(id, 'm5');
  assert.deepEqual(texts(await w.read.history(w.row(id), {from: last.after})), ['m5', 're:m5']);
  const end = await w.read.history(w.row(id), {from: 'start', limit: 50});
  await w.say(id, 'm6');
  assert.deepEqual(texts(await w.read.history(w.row(id), {from: end.after})), ['m6', 're:m6']);
});

test('a session without messages has a history that can be followed', async t => {
  const w = await world(t);
  const id = await w.start();
  const empty = await w.read.history(w.row(id), {});
  assert.deepEqual([empty.items, empty.turns, empty.before], [[], {}, null]);
  await w.say(id, 'first');
  assert.deepEqual(texts(await w.read.history(w.row(id), {from: empty.after})), ['first', 'ok']);
});

test('a cursor of another session or a broken one is refused', async t => {
  const w = await world(t);
  const a = await w.start(), b = await w.start();
  await w.say(a, 'a'); await w.say(b, 'b');
  const {after} = await w.read.history(w.row(a), {});
  for (const from of [after, 'x', '', Buffer.from('{}').toString('base64url'), Buffer.from(JSON.stringify([b, 'nonsense', null])).toString('base64url')])
    await assert.rejects(w.read.history(w.row(b), {from}), {code: 'agent.invalid_cursor'}, from);
});

test('a running action follows the history and the cursor stays before it', async t => {
  const w = await world(t);
  const id = await w.start();
  const turn = await w.say(id, 'a');
  w.running.set(id, [{turnId: 'T2', item: {id: 'c', type: 'commandExecution', status: 'inProgress', startedAtMs: 1}}]);
  const page = await w.read.history(w.row(id), {});
  assert.deepEqual(page.items.map(i => [i.kind, i.status]), [['message', 'completed'], ['message', 'completed'], ['tool', 'inProgress']]);
  assert.deepEqual((await w.read.history(w.row(id), {from: page.after})).items.map(i => i.id), ['c']);
  assert.equal((await w.read.history(w.row(id), {from: 'start', limit: 1})).items.length, 1);
  assert.deepEqual((await w.read.history(w.row(id), {from: page.before ?? 'start', direction: 'backward'})).items, []);
  assert.equal(page.turns[turn.id].status, 'completed');
});

test('a long text is cut so that a page fits into an answer', async t => {
  const w = await world(t);
  const id = await w.start();
  await w.say(id, 'я'.repeat(300_000));
  const [short] = (await w.read.history(w.row(id), {from: 'start', limit: 100})).items, [whole] = (await w.read.history(w.row(id), {from: 'start', limit: 1})).items;
  assert.ok(short.truncated && Buffer.byteLength(short.text) <= 2 ** 21 / 100 && !short.text.includes('\ufffd'));
  assert.deepEqual([whole.truncated, whole.text.length], [undefined, 300_000]);
});

test('turns tell their state, their result and why they failed', async t => {
  const w = await world(t, (_, last) => last.includes('fail') ? {status: 400, message: 'bad thing'} : last.includes('hang') ? new Promise(() => {}) : {text: 'the answer'});
  const id = await w.start();
  const ok = await w.say(id, 'hi'), failed = await w.say(id, 'fail');
  const {startedAt, endedAt, ...result} = await w.read.turn(w.row(id), ok.id);
  assert.deepEqual(result, {turn: ok.id, state: 'ended', status: 'completed', output: 'the answer'});
  assert.ok(Math.abs(startedAt - Date.now()) < 60_000 && endedAt >= startedAt);
  const f = await w.read.turn(w.row(id), failed.id);
  assert.deepEqual([f.status, f.output], ['failed', undefined]);
  assert.match(f.error, /^bad thing$/);
  await assert.rejects(w.read.turn(w.row(id), 'none'), {code: 'agent.turn_not_found'});

  const written = once(w.server, 'item/completed');
  const {turn} = await w.server.rpc('turn/start', {threadId: id, input: [{type: 'text', text: 'hang'}]});
  await written;
  w.index.update(id, {turn: turn.id});
  assert.deepEqual([(await w.read.turn(w.row(id), turn.id)).state, w.read.get(w.row(id)).turn], ['working', {id: turn.id, state: 'working'}]);
  const back = once(w.server, 'back');
  process.kill(w.server.pid, 'SIGKILL');
  await back;
  w.index.cut(id);
  const cut = await w.read.turn(w.row(id), turn.id);
  assert.deepEqual([cut.state, cut.status, cut.error], ['ended', 'failed', 'the app restarted']);
  const page = await w.read.history(w.row(id), {});
  assert.deepEqual(Object.values(page.turns).map(x => x.status).sort(), ['completed', 'failed', 'failed']);
});

test('a summary names the session, its lease only for the list of a terminal', async t => {
  const w = await world(t);
  const id = await w.start({owner: 'P1', title: 'T', preview: 'p', settings: {model: 'm'}, mcpLease: 'M'});
  await w.say(id, 'x');
  w.index.update(id, {state: {...w.row(id).state, lastTurn: 'T9', usage: {tokens: 5, window: 100}, mcp: [{node: 'A', ok: true}], forkedFrom: 'F'}});
  const {createdAt, updatedAt, size, ...rest} = w.read.get(w.row(id));
  assert.deepEqual(rest, {session: id, title: 'T', preview: 'p', turn: {id: 'T9', state: 'ended'}, settings: {model: 'm'}, forkedFrom: 'F', lease: 'L', usage: {tokens: 5, window: 100}, mcp: [{node: 'A', ok: true}]});
  assert.ok(size > 100);
  assert.deepEqual(w.read.list({owner: 'P2'}), {sessions: []});
  const {sessions: [s]} = w.read.list({owner: 'P1'});
  assert.deepEqual(Object.keys(s).sort(), ['createdAt', 'preview', 'session', 'title', 'turn', 'updatedAt']);
  const {sessions: [full]} = w.read.list({leases: true});
  assert.deepEqual([full.session, full.lease, 'cwd' in full], [id, 'L', true]);
  w.usage.set(id, {tokens: 7, window: 9});
  assert.deepEqual(w.read.get(w.row(id)).usage, {tokens: 7, window: 9}, 'a loaded session knows better');
});

test('a read starts nothing', async t => {
  const w = await world(t);
  const id = await w.start(), {id: turn} = await w.say(id, 'hi');
  const back = once(w.server, 'back');
  process.kill(w.server.pid, 'SIGKILL');
  await back;
  // Only what comes from this file: other tests run beside it.
  const children = () => {
    const parents = new Map(readdirSync('/proc').filter(d => /^\d+$/.test(d)).map(d => { try { const [state, parent] = readFileSync(`/proc/${d}/stat`, 'utf8').split(') ')[1].split(' '); return state === 'Z' ? [] : [Number(d), Number(parent)]; } catch { return []; } }));
    const own = pid => { for (let p = pid; p; p = parents.get(p)) if (p === process.pid) return true; return false; };
    return [...parents.keys()].filter(p => p && own(p)).sort().join();
  };
  const before = children(), pid = w.server.pid;
  w.read.list({direct: true}); w.read.get(w.row(id));
  assert.equal((await w.read.history(w.row(id), {})).items.length, 2);
  assert.equal((await w.read.turn(w.row(id), turn)).output, 'ok');
  assert.deepEqual([children(), w.server.pid, (await w.server.rpc('thread/loaded/list')).data], [before, pid, []]);
});
