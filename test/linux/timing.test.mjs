// How long the methods of a session take in a real pappai. Fails when a read stops being cheap, prints the table of
// docs/dev/timing.md.
import assert from 'node:assert/strict';
import { test, until, world } from './codex-world.ts';

const TURNS = Number(process.env.TURNS ?? 400), READS = 30, ANSWER = 'слово '.repeat(400);
const at = (list, q) => list.toSorted((a, b) => a - b)[Math.min(list.length - 1, Math.floor(list.length * q))];

/** A caller whose answers are timed when they arrive: the helper of the controller's tests looks every 20 ms. */
function clock(c, app) {
  const waiting = new Map();
  let n = 1_000_000;
  c.conn.out.push = m => { Array.prototype.push.call(c.conn.out, m); waiting.get(m.id)?.(m); return 0; };
  const once = async (method, input = {}) => {
    const id = ++n, t0 = performance.now();
    const m = await new Promise(resolve => { waiting.set(id, resolve); c.conn.conn.receive(Buffer.from(`${JSON.stringify({id, method: 'call', params: {node: app, method, input}})}\n`)); });
    const ms = performance.now() - t0;
    waiting.delete(id);
    assert.ok(!m.error, `${method}: ${JSON.stringify(m.error)}`);
    return {ms, result: m.result};
  };
  return {once, many: async (method, input, count = READS) => { const list = []; for (let i = 0; i < count; i++) list.push((await once(method, input)).ms); return list; }};
}

test('reads cost no more than a call, a session starts within a second', {timeout: 200_000}, async t => {
  const w = await world(t, {answer: (_, last) => {
    // The requests of a long session are megabytes each: only their number is kept.
    w?.provider.requests.splice(-1, 1, null);
    if (last.includes('_output')) return {text: 'ran'};
    const text = JSON.parse(last).content?.at(-1).text ?? '';
    return text.startsWith('run ') ? {call: {name: 'exec_command', args: {cmd: text.slice(4), yield_time_ms: 25_000}}} : {text: text === 'long' ? ANSWER : 'ok'};
  }});
  const main = await w.main(), p = await w.profile('p', main), direct = await w.caller('direct', main), through = await w.caller('through', p.id);
  const rows = [], failures = [], row = (...r) => { rows.push(r); if (process.env.TRACE) console.log(r.join(' | ')); };
  const ways = {MAIN: {c: direct, clock: clock(direct, main)}, profile: {c: through, clock: clock(through, p.id)}};

  // The same long session and some short ones on both ways.
  const t0 = performance.now();
  await Promise.all(Object.values(ways).map(async way => {
    way.long = await way.c.create();
    for (let i = 0; i < TURNS; i++) way.last = (await way.clock.once('agent.session.run', {session: way.long, input: 'long'})).result.turn;
    for (let i = 0; i < 10; i++) await way.c.create();
  }));
  const {size} = await direct.call('agent.session.get', {session: ways.MAIN.long});
  console.log(`${TURNS} turns on both ways in ${Math.round((performance.now() - t0) / 1000)} s, ${(size / 2 ** 20).toFixed(1)} MiB each`);

  const reads = async state => {
    for (const [name, {clock: k, long, last}] of Object.entries(ways)) {
      const first = (await k.once('agent.session.history', {session: long, limit: 50}));
      const base = at(await k.many('agent.config.get', {}), 0.5);
      const cases = {
        'agent.config.get (base)': ['agent.config.get', {}], 'session.list': ['agent.session.list', {}], 'session.get': ['agent.session.get', {session: long}],
        'session.history, end': ['agent.session.history', {session: long, limit: 50}], 'session.history, start': ['agent.session.history', {session: long, from: 'start', limit: 50}],
        'session.history, next page': ['agent.session.history', {session: long, from: first.result.before, direction: 'backward', limit: 50}], 'session.turn.get': ['agent.session.turn.get', {session: long, turn: last}],
      };
      if (state !== 'loaded') row(state, name, 'the first history', first.ms, first.ms);
      for (const [label, [method, input]] of Object.entries(cases)) {
        const list = await k.many(method, input), median = at(list, 0.5);
        row(state, name, label, median, at(list, 0.95));
        if (median > base + 100) failures.push(`${state}, ${name}, ${label}: ${Math.round(median)} ms, base ${Math.round(base)}`);
      }
    }
  };
  await reads('loaded');
  for (const [name, {c, clock: k}] of Object.entries(ways)) {
    const made = [], sent = [], again = [], removed = [];
    for (let i = 0; i < 5; i++) {
      const {ms, result: {session}} = await k.once('agent.session.create', {lease: c.lease, settings: {cwd: c.project}});
      made.push(ms);
      for (const list of [sent, again]) {
        const before = c.events('agent.session.turn.output').length;
        list.push((await k.once('agent.session.send', {session, input: 'hi'})).ms);
        await until('the turn', () => c.events('agent.session.turn.output').length > before);
      }
      removed.push((await k.once('agent.session.delete', {session})).ms);
    }
    for (const [label, list] of Object.entries({'session.create': made, 'session.send, first': sent, 'session.send, next': again, 'session.delete': removed})) {
      const median = at(list, 0.5);
      row('loaded', name, label, median, at(list, 0.95));
      if (median > 1000) failures.push(`${name}, ${label}: ${Math.round(median)} ms`);
    }
  }
  const other = await direct.create();
  await direct.call('agent.session.send', {session: other, input: 'run sleep 25'});
  await reads('during a turn of another session');
  await direct.call('agent.session.interrupt', {session: other});

  await w.own(main, '$.lifecycle.stop');
  await w.own(main, '$.lifecycle.start');
  await until('the account', async () => (await w.own(p.id, 'agent.status')).account.state === 'ok');
  await reads('after a restart of MAIN');
  row('after a restart of MAIN', 'MAIN', 'session.send, long session', ...Array(2).fill((await ways.MAIN.clock.once('agent.session.send', {session: ways.MAIN.long, input: 'hi'})).ms));

  console.log(['| State | Way | Method | Median, ms | p95, ms |', '|---|---|---|---:|---:|', ...rows.map(([s, way, m, a, b]) => `| ${s} | ${way} | \`${m}\` | ${a.toFixed(1)} | ${b.toFixed(1)} |`)].join('\n'));
  assert.deepEqual(failures, []);
});
