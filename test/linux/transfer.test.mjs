// Sessions between two APPs with accounts of their own, as `pappai call` moves them.
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { sleep, test, until, world } from './codex-world.ts';

const FULL = 'codex/openai';
const files = (w, id, name) => { try { return readdirSync(join(w.dir, name, '.pappai-codex', id, 'codex/sessions'), {recursive: true}).filter(f => f.endsWith('.jsonl')).length; } catch { return 0; } };
/** Two main APPs and the same person at both. */
async function pair(t) {
  const w = await world(t), a = await w.main(), b = await w.main([], 'second');
  return {w, a, b, from: await w.caller('from', a), to: await w.caller('to', b)};
}
async function talk(c) {
  const session = await c.create({title: 'Work'});
  await c.run(session, 'run echo pelican; pappai me');
  return session;
}
const exported = async (c, session, format, method = 'agent.session.export') => { const {code, out, err} = await (await c.cli(method, {session, format}, 'stdout')).end; assert.equal(code, 0, err); return out; };
const imported = async (c, data, input = {}) => { const {child, end} = await c.cli('agent.session.import', {lease: c.lease, settings: {cwd: c.project}, ...input}, 'stdin'); child.stdin.end(data); return end; };
const failure = ({code, err}) => { assert.notEqual(code, 0); return JSON.parse(err.trim().split('\n').at(-1)).code; };
/** What the model saw last. */
const seen = w => JSON.stringify(w.provider.requests.at(-1));

for (const format of [FULL, 'history']) test(`a session moves as ${format} and works with the lease of its new place`, async t => {
  const {w, from, to} = await pair(t), session = await talk(from);
  assert.deepEqual((await from.call('agent.session.export', {session})).formats.map(f => f.format), [FULL, 'history']);
  const {code, out, err} = await imported(to, await exported(from, session, format));
  assert.equal(code, 0, err);
  const made = JSON.parse(out);
  assert.equal(made.format, format);
  assert.equal((await to.call('agent.session.get', {session: made.session})).title, 'Work');
  await from.call('agent.session.delete', {session});
  await to.run(made.session, 'run pwd; pappai me; ls -d ${from.project}'.replace('${from.project}', from.project));
  const last = JSON.stringify(w.provider.requests.at(-1).input.at(-1));
  assert.ok([to.project, to.lease, made.session].every(x => last.includes(x)) && !last.includes(from.lease) && !last.includes(session), last);
  assert.match(last, /No such file/);
  assert.ok(seen(w).includes('pelican'));
  const {items} = await to.call('agent.session.history', {session: made.session});
  assert.deepEqual(items.map(i => i.role ?? i.kind), ['user', 'tool', 'assistant', 'user', 'tool', 'assistant']);
});

test('a session moves out of a profile and into one, and the terminal has methods of its own', async t => {
  const {w, a, b} = await pair(t), [p, q] = [await w.profile('p', a), await w.profile('q', b)], [cp, cq] = [await w.caller('cp', p.id), await w.caller('cq', q.id)];
  const session = await talk(cp), {code, out, err} = await imported(cq, await exported(cp, session, FULL), {title: 'Moved'});
  assert.equal(code, 0, err);
  const made = JSON.parse(out).session;
  assert.equal((await cq.call('agent.session.list')).sessions[0].title, 'Moved');
  assert.equal((await cq.run(made, 'go on')).status, 'completed');
  assert.ok(seen(w).includes('pelican'));
  assert.deepEqual((await w.own(p.id, 'codex.sessions.list')).sessions.map(s => s.session), [session]);
  assert.deepEqual((await w.own(q.id, 'codex.sessions.list')).sessions.map(s => s.session), [made]);
  assert.equal((await w.own(p.id, 'codex.sessions.export', {session})).formats.length, 2);
  assert.equal((await w.owner.call(q.id, 'codex.sessions.export', {session})).error.code, 'agent.session_not_found');
  assert.equal((await cp.raw('codex.sessions.list')).error.code, 'pappai.permission_denied');
});

test('a package of 20 MiB goes in and out', async t => {
  const {to} = await pair(t), line = l => JSON.stringify(l) + '\n', big = 'x'.repeat(2 ** 20);
  const data = [line({v: 1, format: 'history', agent: 'other', title: 'Big', turns: 20}), ...Array.from({length: 20}, (_, i) => line({type: 'turn', time: 1e12 + i}) + line({type: 'user', text: `n${i}`}) + line({type: 'tool', name: 'read', input: '{}', output: big}) + line({type: 'assistant', text: 'ok'})), line({end: true})].join('');
  const {code, out, err} = await imported(to, data);
  assert.equal(code, 0, err);
  const {session} = JSON.parse(out), back = await exported(to, session, 'history');
  assert.ok(back.length > 20 * 2 ** 20, `${back.length}`);
  assert.deepEqual(back.split('\n').filter(Boolean).map(l => JSON.parse(l)).filter(l => l.type === 'tool').map(l => l.output.length), Array(20).fill(2 ** 20));
});

test('an import that is cut, whose package ends early or whose lease closes leaves nothing', async t => {
  const {w, a, b, from, to} = await pair(t), session = await talk(from), data = await exported(from, session, FULL), half = data.slice(0, data.lastIndexOf('\n', data.length - 20) + 1);
  const nothing = what => until(what, async () => !(await w.own(b, 'codex.sessions.list')).sessions.length && files(w, b, 'second') === 0);
  const start = async () => { const call = await to.cli('agent.session.import', {lease: to.lease, settings: {cwd: to.project}}, 'stdin'); call.child.stdin.write(half); await sleep(1500); return call; };
  assert.equal(failure(await imported(to, half)), 'invalid_package');
  await nothing('after an early end');
  const cut = await start();
  cut.child.kill('SIGKILL');
  await cut.end; await nothing('after a cut');
  const closed = await start();
  await w.own(to.lease, '$.node.delete');
  closed.child.stdin.end(data.slice(half.length));
  assert.equal(failure(await closed.end), 'lease_revoked');
  await nothing('after the lease');
  assert.equal((await from.run(session, 'still here')).status, 'completed');
  assert.ok(files(w, a, 'main') > 0);
});
