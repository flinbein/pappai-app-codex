import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { MethodError } from '@flinbein/pappai-agent-kit/runtime';
import { Images, resetsAt } from '../src/images.mjs';
import { codexHome, fakeProvider, startServer } from './helpers.mjs';

/** The first bytes of a PNG of this size, long enough to have one. */
const png = (width, height, size = 64) => { const b = Buffer.alloc(size); Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex').copy(b); b.writeUInt32BE(width, 16); b.writeUInt32BE(height, 20); return b; };
const url = data => ({image_url: `data:image/png;base64,${data.toString('base64')}`, output_hint: 'x'});
const script = body => body.input.flatMap(i => i.content ?? []).map(c => /```js\n([^]*?)\n```/.exec(c.text)?.[1]).find(Boolean);
const denied = {code: 'permission_denied'};

/** The generator belongs to OpenAI and a stand-in for the model does not get it, so here it is one more tool of the client. */
async function world(t, {answer, draw = () => url(png(1536, 1024)), slot = () => () => {}, generator = true} = {}) {
  const provider = await fakeProvider(t, (body, last) => answer?.(body, last) ?? (last.includes('call_output') ? {text: 'done'} : {exec: script(body)}));
  const home = codexHome(provider), server = await startServer(t, {provider, home});
  const images = new Images({server, home, slot, log: () => {}});
  const drawn = [], own = server.handlers.get('item/tool/call'), rpc = server.rpc.bind(server), threads = [];
  server.handlers.set('item/tool/call', async p => {
    if (p.tool !== 'image_gen__imagegen') return own(p);
    drawn.push({...p.arguments, files: p.arguments.referenced_image_paths?.map(f => readFileSync(f))});
    const image = await draw(p);
    return typeof image === 'string' ? {success: false, contentItems: [{type: 'inputText', text: image}]} : {success: true, structuredContent: image};
  });
  server.rpc = async (method, params, options) => {
    if (method === 'thread/start' && generator) params = {...params, dynamicTools: [...params.dynamicTools, {type: 'function', name: 'image_gen__imagegen', description: 'x', inputSchema: {type: 'object', properties: {}}, outputSchema: {type: 'object', properties: {}}}]};
    const r = await rpc(method, params, options);
    if (method === 'thread/start') threads.push(r.thread);
    return r;
  };
  const clean = async () => {
    assert.deepEqual(existsSync(join(home, 'images')) ? readdirSync(join(home, 'images')) : [], [], 'no references are left');
    assert.ok(!existsSync(join(home, 'codex/generated_images')) || !readdirSync(join(home, 'codex/generated_images')).length);
    // Codex unloads it later by itself.
    for (const {id} of threads) assert.notEqual((await rpc('thread/read', {threadId: id})).thread.status.type, 'active', 'no turn runs');
  };
  return {provider, home, server, images, drawn, threads, clean, sent: () => JSON.stringify(provider.requests)};
}
const files = ({read = {}, refuse} = {}) => {
  const written = {};
  return {written, read: async p => { if (!read[p]) throw new MethodError('permission_denied', `No access to ${p}`); return read[p]; },
    check: async p => { if (p === refuse) throw new MethodError('permission_denied', `Cannot write ${p}`); }, write: async (p, data) => { written[p] = data; }};
};

test('an image is drawn without the prompt reaching the model that runs the script', async t => {
  const w = await world(t);
  const ref = png(8, 8);
  const r = await w.images.generate({prompt: 'SECRET cube', references: [{name: '/a.png', data: ref}], transparentBackground: true});
  assert.deepEqual([r.width, r.height, r.bytes, r.data.equals(png(1536, 1024))], [1536, 1024, 64, true]);
  assert.deepEqual([w.drawn[0].prompt, w.drawn[0].transparent_background, w.drawn[0].files[0].equals(ref)], ['SECRET cube', true, true]);
  assert.ok(w.provider.requests.length >= 1 && !w.sent().includes('SECRET'));
  assert.equal(w.threads[0].ephemeral, true);
  await w.clean();
});

test('without references the generator gets only the prompt', async t => {
  const w = await world(t);
  await w.images.generate({prompt: 'p'});
  assert.deepEqual(w.drawn, [{prompt: 'p', files: undefined}]);
});

test('a changed script gets neither the prompt nor an image out', async t => {
  const w = await world(t, {answer: (body, last) => last.includes('call_output') ? null : {exec: script(body).replace('const args', 'const  args')}});
  await assert.rejects(w.images.generate({prompt: 'SECRET'}), {code: 'imagegen_unavailable'});
  assert.deepEqual(w.drawn, []);
  assert.ok(!w.sent().includes('SECRET'));
  await w.clean();
});

test('a model that runs no script, or has no generator, means that images are not available', async t => {
  const [a, b] = [await world(t, {answer: () => ({text: 'I cannot'})}), await world(t, {generator: false})];
  for (const w of [a, b]) { await assert.rejects(w.images.generate({prompt: 'p'}), {code: 'imagegen_unavailable'}); await w.clean(); }
});

test('a refusal of the generator reaches the caller in its words', async t => {
  const w = await world(t, {draw: () => 'This request was refused: policy'});
  await assert.rejects(w.images.generate({prompt: 'p'}), e => e.code === 'agent.turn_failed' && /refused: policy/.test(e.message));
  await w.clean();
});

test('a used up subscription is a quota error', async t => {
  const w = await world(t, {answer: () => ({status: 429, message: 'limit', type: 'usage_limit_reached'})});
  await assert.rejects(w.images.generate({prompt: 'p'}), {code: 'agent.quota_exceeded'});
  await w.clean();
  const at = seconds => new Date(seconds * 1000).toISOString();
  assert.equal(resetsAt({primary: {usedPercent: 100, resetsAt: 1800000000}, secondary: {usedPercent: 40, resetsAt: 1900000000}}), at(1800000000));
  assert.equal(resetsAt({primary: {usedPercent: 100, resetsAt: 1800000000}, secondary: {usedPercent: 100, resetsAt: 1900000000}}), at(1900000000));
  for (const none of [null, {}, {primary: {usedPercent: 10, resetsAt: 1800000000}}, {primary: {usedPercent: 100, resetsAt: null}}]) assert.equal(resetsAt(none), undefined);
});

test('wrong references are refused before anything is sent', async t => {
  const w = await world(t), generate = references => w.images.generate({prompt: 'p', references});
  await assert.rejects(generate(Array.from({length: 6}, () => ({name: 'a', data: png(1, 1)}))), {code: 'invalid_input'});
  await assert.rejects(generate([{name: '/notes.txt', data: Buffer.from('hello')}]), e => e.code === 'invalid_input' && e.message.includes('/notes.txt'));
  await assert.rejects(generate([{name: '/big.png', data: png(1, 1, 20 * 1024 * 1024 + 1)}]), {code: 'invalid_input'});
  assert.equal(w.provider.requests.length, 0);
});

test('a cancelled image ends its session', async t => {
  const stop = new AbortController();
  const w = await world(t, {draw: () => { stop.abort(); return new Promise(r => setTimeout(r, 300, url(png(1, 1)))); }});
  await assert.rejects(w.images.generate({prompt: 'p', signal: stop.signal}), {code: 'pappai.cancelled'});
  await w.clean();
});

test('images take the turns of the account and give them back', async t => {
  let free = 1;
  const w = await world(t, {slot: () => { if (!free) throw new MethodError('agent.busy', 'Too many'); free--; return () => { free++; }; }});
  const both = await Promise.allSettled([w.images.generate({prompt: 'a'}), w.images.generate({prompt: 'b'})]);
  assert.deepEqual(both.map(r => r.reason?.code ?? r.status), ['fulfilled', 'agent.busy']);
  assert.equal(free, 1);
});

test('drawTo reads and writes with the rights of the caller, and checks the target first', async t => {
  const w = await world(t);
  const f = files({read: {'/a.png': png(5, 5)}, refuse: '/no.png'});
  assert.deepEqual(await w.images.drawTo({files: f, prompt: 'p', references: ['/a.png'], out: '/b.png'}), {path: '/b.png', width: 1536, height: 1024, bytes: 64});
  assert.ok(f.written['/b.png'].equals(png(1536, 1024)));
  const before = w.provider.requests.length;
  await assert.rejects(w.images.drawTo({files: f, prompt: 'p', out: '/no.png'}), denied);
  await assert.rejects(w.images.drawTo({files: f, prompt: 'p', references: ['/x.png'], out: '/b.png'}), denied);
  assert.equal(w.provider.requests.length, before);
});

test('a start clears what an APP that died has left', async t => {
  const w = await world(t);
  const { mkdirSync, writeFileSync } = await import('node:fs');
  for (const dir of ['images/x', 'codex/generated_images/x']) { mkdirSync(join(w.home, dir), {recursive: true}); writeFileSync(join(w.home, dir, 'a.png'), 'x'); }
  new Images({server: w.server, home: w.home, slot: () => () => {}, log: () => {}});
  assert.deepEqual(['images', 'codex/generated_images'].map(d => existsSync(join(w.home, d))), [false, false]);
});
