import assert from 'node:assert/strict';
import { PassThrough, Readable, Writable } from 'node:stream';
import test from 'node:test';
import { MethodError } from '@flinbein/pappai-agent-kit/runtime';
import { imagegenMethods } from '../src/imagegen.mjs';

const png = (width, height, size = 64) => { const b = Buffer.alloc(size, 7); Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex').copy(b); b.writeUInt32BE(width, 16); b.writeUInt32BE(height, 20); return b; };
const IMAGE = png(1536, 1024, 300_000);
const SIZE = {width: 1536, height: 1024, bytes: IMAGE.length};

/** A main APP and a profile whose `pappai call` reaches the method of the main APP. */
function world({busy = false, mainDraws = true, profileDraws = true, generate, tree = {}, provider} = {}) {
  const w = {drawn: [], closed: 0, children: [], tree};
  const files = async lease => {
    const allow = path => { if (lease !== 'LENT' || !path.startsWith('/w/')) throw new MethodError('permission_denied', `The lease does not give access to ${path}`); };
    return {read: async p => { allow(p); return tree[p]; }, check: async p => allow(p), write: async (p, data) => { tree[p] = data; }, close: () => { w.closed++; }};
  };
  const images = {reserved: async run => {
    if (busy) throw new MethodError('agent.busy', 'Too many turns');
    return run(async o => { w.drawn.push(o); return generate ? generate(o) : {data: IMAGE, ...SIZE}; });
  }};
  const config = (imagegen, own) => ({get: () => ({config: {imagegen, ...(own ? {provider: own} : {})}})});
  const main = imagegenMethods({config: config(mainDraws, provider), leaseFiles: files, agent: {mode: 'self', local: async () => ({images}),
    checkAccount: async ({call}) => { if (call.lease !== 'P1') throw new MethodError('permission_denied', 'no'); }}});
  const spawn = (command, args) => () => {
    w.children.push([command, ...args]);
    const stdin = new PassThrough(), stdout = new PassThrough(), abort = new AbortController();
    const closed = main['account.imagegen']({}, {call: {lease: args[1], streams: {stdin: true, stdout: true}}, signal: abort.signal, stdin: async () => stdin, stdout: async () => stdout})
      .then(() => ({}), e => { stdout.end(); return {error: {code: e.code, message: e.message, data: e.data}}; });
    return {stdin, stdout, closed, kill: () => abort.abort()};
  };
  const profile = imagegenMethods({config: config(profileDraws), leaseFiles: files, spawn, agent: {mode: 'lease', account: async () => ({lease: 'P1', main: 'MAIN'})}});
  const call = (who, input, {lent = 'LENT', stdout = false, signal = new AbortController().signal} = {}) => {
    const parts = [];
    return who['codex.imagegen'](input, {call: {lent, streams: stdout ? {stdout: true} : {}}, signal, stdout: async () => new Writable({write(d, _, next) { parts.push(d); next(); }})})
      .then(result => ({result, sent: Buffer.concat(parts)}));
  };
  return Object.assign(w, {main, profile, call});
}

test('a profile draws exactly as the main APP does', async () => {
  for (const who of ['main', 'profile']) {
    const w = world({tree: {'/w/a.png': png(8, 8), '/w/b.png': png(9, 9, 2_000_000)}});
    const {result} = await w.call(w[who], {prompt: 'Куб', references: ['/w/a.png', '/w/b.png'], out: '/w/out.png', transparentBackground: true});
    assert.deepEqual(result, {path: '/w/out.png', ...SIZE}, who);
    assert.ok(w.tree['/w/out.png'].equals(IMAGE), who);
    const [{prompt, references, transparentBackground}] = w.drawn;
    assert.deepEqual([prompt, transparentBackground, references.map(r => r.name), references[1].data.equals(w.tree['/w/b.png'])], ['Куб', true, ['/w/a.png', '/w/b.png'], true], who);
    assert.equal(w.closed, 1);
  }
  const w = world();
  await w.call(w.profile, {prompt: 'p', out: '/w/o.png'});
  assert.deepEqual(w.children, [['pappai', '--as', 'P1', 'call', 'MAIN', 'account.imagegen', '{}', '--stdin', '--stdout']]);
});

test('without `out` the image goes to stdout, with it stdout stays empty', async () => {
  for (const who of ['main', 'profile']) {
    const w = world();
    const {result, sent} = await w.call(w[who], {prompt: 'p'}, {stdout: true, lent: null});
    assert.deepEqual([result, sent.equals(IMAGE)], [SIZE, true], who);
    assert.equal((await w.call(w[who], {prompt: 'p', out: '/w/o.png'}, {stdout: true})).sent.length, 0);
    await assert.rejects(w.call(w[who], {prompt: 'p'}), {code: 'invalid_input'});
  }
});

test('the files are those that the call lends', async () => {
  const w = world();
  for (const who of [w.main, w.profile]) {
    await assert.rejects(w.call(who, {prompt: 'p', out: '/x/o.png'}), {code: 'permission_denied', message: /\/x\/o\.png/});
    await assert.rejects(w.call(who, {prompt: 'p', references: ['/x/a.png'], out: '/w/o.png'}), {code: 'permission_denied'});
    await assert.rejects(w.call(who, {prompt: 'p', out: '/w/o.png'}, {lent: null}), {code: 'permission_denied', message: /--write/});
    await assert.rejects(w.call(who, {prompt: 'p', out: 'o.png'}), {code: 'invalid_input', message: /absolute/});
    await assert.rejects(w.call(who, {prompt: 'p', references: Array(6).fill('/w/a.png'), out: '/w/o.png'}), {code: 'invalid_input'});
  }
  assert.deepEqual(w.drawn, []);
});

test('each APP has a switch of its own', async () => {
  let w = world({profileDraws: false});
  await assert.rejects(w.call(w.profile, {prompt: 'p', out: '/w/o.png'}), {code: 'imagegen_disabled'});
  await w.call(w.main, {prompt: 'p', out: '/w/o.png'});
  w = world({mainDraws: false});
  await assert.rejects(w.call(w.main, {prompt: 'p', out: '/w/o.png'}), {code: 'imagegen_disabled'});
  await w.call(w.profile, {prompt: 'p', out: '/w/o.png'});
});

test('another provider has no images, for a profile neither', async () => {
  const w = world({provider: {baseUrl: 'https://x.example', name: 'x.example'}});
  for (const who of ['main', 'profile']) await assert.rejects(w.call(w[who], {prompt: 'p', out: '/w/o.png'}), {code: 'imagegen_disabled', message: /x\.example/}, who);
  assert.deepEqual(w.drawn, []);
});

test('the errors of the main APP reach the caller of a profile', async () => {
  const w = world({generate: () => { throw new MethodError('agent.quota_exceeded', 'used up', {resetsAt: 'T'}); }});
  await assert.rejects(w.call(w.profile, {prompt: 'p', out: '/w/o.png'}), {code: 'agent.quota_exceeded', message: 'used up', data: {resetsAt: 'T'}});
  assert.deepEqual(w.tree, {});
});

test('a caller that leaves a profile stops the image', async () => {
  const w = world({generate: ({signal}) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(new MethodError('pappai.cancelled', 'x'))))}), abort = new AbortController();
  const drawing = w.call(w.profile, {prompt: 'p', out: '/w/o.png'}, {signal: abort.signal});
  while (!w.drawn.length) await new Promise(r => setTimeout(r, 5));
  abort.abort();
  await assert.rejects(drawing, {code: 'pappai.cancelled'});
});

test('account.imagegen serves only profiles and checks what they send', async () => {
  const w = world();
  const send = (parts, lease = 'P1') => w.main['account.imagegen']({}, {call: {lease, streams: {stdin: true, stdout: true}}, signal: new AbortController().signal, stdin: async () => Readable.from(parts), stdout: async () => new PassThrough().resume()});
  await assert.rejects(send([], null), {code: 'permission_denied'});
  const head = o => Buffer.from(JSON.stringify(o) + '\n');
  for (const parts of [[], [Buffer.from('{}\n')], [Buffer.from('nonsense\n')], [head({prompt: 'p', references: [{name: 'a', size: 5}]}), Buffer.from('abc')], [head({prompt: 'p', references: []}), Buffer.from('abc')], [head({prompt: 'p', references: [{name: 'a', size: -1}]})], [head({prompt: 'p', references: Array(6).fill({name: 'a', size: 0})})]])
    await assert.rejects(send(parts), {code: 'invalid_input'});
  assert.deepEqual(w.drawn, []);
});

test('a busy account refuses before it takes the files', async () => {
  const w = world({busy: true, tree: {'/w/a.png': png(8, 8)}});
  let read = false;
  await assert.rejects(w.main['account.imagegen']({}, {call: {lease: 'P1', streams: {stdin: true, stdout: true}}, signal: new AbortController().signal, stdin: async () => { read = true; return Readable.from([]); }, stdout: async () => new PassThrough()}), {code: 'agent.busy'});
  assert.ok(!read);
  await assert.rejects(w.call(w.main, {prompt: 'p', references: ['/x/refused.png'], out: '/w/o.png'}), {code: 'agent.busy'});
  await assert.rejects(w.call(w.profile, {prompt: 'p', references: ['/w/a.png'], out: '/w/o.png'}), {code: 'agent.busy'});
});
