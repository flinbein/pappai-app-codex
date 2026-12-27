// Images in the real sandboxes: whose files are read and written. The generator is a stand-in (see fake-generator.mjs).
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, world } from './codex-world.ts';

const REF = Buffer.concat([Buffer.from('89504e470d0a1a0a0000000d4948445200000008000000080806000000', 'hex'), Buffer.from('REFERENCE')]);
const SIZE = 1_500_000 + 24;
const script = body => body.input.flatMap(i => i.content ?? []).map(c => /```js\n([^]*?)\n```/.exec(c.text)?.[1]).find(Boolean);
const answer = (body, last) => {
  if (last.includes('call_output')) return {text: 'ran'};
  const code = script(body);
  if (code) return {exec: code};
  const text = JSON.parse(last).content?.at(-1).text ?? '';
  if (text.startsWith('run ')) return {call: {name: 'exec_command', args: {cmd: text.slice(4), yield_time_ms: 25_000}}};
  if (text.startsWith('draw ')) return {call: {name: 'imagegen', namespace: 'mcp__images', args: JSON.parse(text.slice(5))}};
  return {text: `re:${text}`};
};
/** pappai as this node, with the folder of the caller lent as the flags say. */
const cli = (node, args) => new Promise(resolve => execFile('pappai', ['--as', node, ...args], {encoding: 'buffer', maxBuffer: 1e8}, (e, out, err) => resolve({code: e ? e.code : 0, out, err: err.toString()})));

async function pair(t) {
  const w = await world(t, {answer, generator: true}), main = await w.main(), p = await w.profile('p', main), c = await w.caller('c', p.id, {rights: []});
  writeFileSync(join(c.project, 'a.png'), REF);
  return {w, main, p, c, at: name => join(c.project, name)};
}
const drawn = (file, prompt) => { const data = readFileSync(file); assert.ok(data.includes(prompt) && data.includes('REFERENCE'), file); return data.length; };

test('a caller draws through a profile with the files of the call', async t => {
  const {w, main, p, c, at} = await pair(t);
  const call = (node, input, ...flags) => cli(c.id, ['call', node, 'codex.imagegen', JSON.stringify(input), ...flags]);
  const early = await call(p.id, {prompt: 'x', references: [at('a.png')], out: at('b.png')}, '--read', at('a.png'), '--write', at('b.png'));
  assert.match(early.err, /not_found.*b\.png.*lend its folder/);
  const made = await call(p.id, {prompt: 'CUBE', references: [at('a.png')], out: at('b.png')}, '--write', c.project);
  assert.equal(made.code, 0, made.err);
  const result = JSON.parse(made.out.length ? made.out.toString() : made.err);
  assert.deepEqual([result.path, result.width, result.height, result.bytes], [at('b.png'), 640, 480, drawn(at('b.png'), 'CUBE')]);
  const again = await call(p.id, {prompt: 'BALL', references: [at('a.png')], out: at('b.png')}, '--read', at('a.png'), '--write', at('b.png'));
  assert.equal(again.code, 0, again.err);
  drawn(at('b.png'), 'BALL');
  const piped = await call(p.id, {prompt: 'PIPE'}, '--stdout');
  assert.equal(piped.out.length, SIZE + 4, piped.err);
  for (const flags of [['--read', at('a.png')], ['--write', at('b.png')]]) {
    const refused = await call(p.id, {prompt: 'x', references: [at('a.png')], out: at('c.png')}, ...flags);
    assert.notEqual(refused.code, 0);
    assert.match(refused.err, /permission_denied|not_found/);
  }
  assert.ok(!existsSync(at('c.png')));
  void main;
});

test('an agent draws with its tool and with the program, in the lease of its session', async t => {
  const {w, p, c, at} = await pair(t);
  mkdirSync(at('sub'));
  const session = await c.create();
  await c.run(session, `draw ${JSON.stringify({prompt: 'TOOL', references: [at('a.png')], out: at('sub/t.png')})}`);
  assert.match(w.printed(), /sub\/t\.png/);
  drawn(at('sub/t.png'), 'TOOL');
  await c.run(session, `draw ${JSON.stringify({prompt: 'x', out: join(w.dir, 'main', 'x.png')})}`);
  assert.match(w.printed(), /permission_denied|not_found/);
  assert.ok(!existsSync(join(w.dir, 'main', 'x.png')));
  const {items} = await c.call('agent.session.history', {session});
  assert.ok(!JSON.stringify(items).includes('base64'));
  // The lease of the session has the right to call the method, so its processes may.
  const d = await w.caller('d', p.id, {lease: {rpc: [{node: p.id, methods: 'codex.imagegen'}]}, rights: [{node: p.id, methods: 'codex.imagegen'}]});
  writeFileSync(join(d.project, 'a.png'), REF);
  const other = await d.create();
  await d.run(other, `run pappai call ${p.id} codex.imagegen '${JSON.stringify({prompt: 'INSIDE', references: [join(d.project, 'a.png')], out: join(d.project, 'b.png')})}' --write ${d.project}`);
  assert.ok(existsSync(join(d.project, 'b.png')), w.printed());
  drawn(join(d.project, 'b.png'), 'INSIDE');
  await d.run(other, `run touch /tmp/n.png; pappai call ${p.id} codex.imagegen '${JSON.stringify({prompt: 'TMP', out: '/tmp/n.png'})}' --write /tmp/n.png; ls -l /tmp/n.png`);
  assert.match(w.printed(), new RegExp(String(SIZE + 3)));
});

test('an image is not drawn into a /tmp that nobody lent', async t => {
  const {w, p, c, at} = await pair(t), call = (out, ...flags) => cli(c.id, ['call', p.id, 'codex.imagegen', JSON.stringify({prompt: 'LOST', references: [at('a.png')], out}), '--read', at('a.png'), ...flags]);
  await cli(c.id, ['run', 'mkdir', '/tmp/ro', '/tmp/rw']);
  const before = w.provider.requests.length;
  for (const [out, ...flags] of [['/tmp/y.png'], ['/tmp/ro/y.png', '--read', '/tmp/ro'], ['/tmp/y.png', '--write', '/tmp/rw']]) {
    const refused = await call(out, ...flags);
    assert.notEqual(refused.code, 0, out);
    assert.match(refused.err, /permission_denied/);
  }
  const d = await w.caller('d', p.id, {lease: {files: {open: [{action: 'open'}]}}}), session = await d.create();
  await d.run(session, `draw ${JSON.stringify({prompt: 'LOST', out: '/tmp/y.png'})}`);
  assert.match(w.printed(), /permission_denied/);
  await d.run(session, `draw ${JSON.stringify({prompt: 'x', references: ['/dev/zero'], out: join(d.project, 'o.png')})}`);
  assert.match(w.printed(), /invalid_input/);
  assert.ok(!w.provider.requests.slice(before).some(r => script(r)));
  assert.equal((await call('/tmp/rw/y.png', '--write', '/tmp/rw')).code, 0);
  const listed = await cli(c.id, ['run', 'ls', '-A', '/tmp/rw', '/tmp/ro']);
  assert.equal(listed.out.toString().trim(), '/tmp/ro:\n\n/tmp/rw:\ny.png');
});
