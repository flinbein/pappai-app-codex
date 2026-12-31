import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { listModels } from '../src/models.mjs';
import { catalogOf, checkKey, codexBase, mergeModels, providerFlags, readModels } from '../src/provider.mjs';
import { hide, redact } from '../src/server.mjs';
import { fakeProvider } from './provider.mjs';
import { startServer } from './helpers.mjs';

const DEEPSEEK = {object: 'list', data: [
  {id: 'deepseek-flash', name: 'DeepSeek-V4.1-Flash', context_window: 1048576, input_modalities: ['text', 'image'], output_modalities: ['text'], effort: {supported_levels: ['low', 'high', 'max'], default_level: 'high'}},
  {id: 'deepseek-v4-pro', name: 'DeepSeek-V4-Pro', context_window: 1048576, input_modalities: ['text'], output_modalities: ['text'], effort: {supported_levels: ['low', 'high', 'max'], default_level: 'high'}}]};
const router = (id, extra = {}) => ({id, name: id, context_length: 1050000, architecture: {input_modalities: ['file', 'image', 'text'], output_modalities: ['text']}, supported_parameters: ['tools'],
  reasoning: {supported_efforts: ['max', 'xhigh', 'high', 'medium', 'low', 'none'], default_effort: 'medium'}, ...extra});
const ROUTER = {data: [router('openai/luna'), router('no/tools', {supported_parameters: ['seed']}), router('no/text', {architecture: {input_modalities: ['text'], output_modalities: ['image']}}),
  router('no/responses', {endpoints: ['/api/v1/completions']}), router('plain/model', {architecture: {input_modalities: ['text'], output_modalities: ['text']}, reasoning: undefined, endpoints: ['/api/v1/responses']})]};

test('the models of DeepSeek and of OpenRouter are read from their own fields', async t => {
  const deepseek = await fakeProvider(t, undefined, {models: DEEPSEEK, keys: ['k-1']}), openrouter = await fakeProvider(t, undefined, {models: ROUTER});
  assert.deepEqual(await readModels({baseUrl: deepseek.url, key: 'k-1'}), [
    {id: 'deepseek-flash', name: 'DeepSeek-V4.1-Flash', window: 1048576, efforts: ['low', 'high', 'max'], defaultEffort: 'high', images: true},
    {id: 'deepseek-v4-pro', name: 'DeepSeek-V4-Pro', window: 1048576, efforts: ['low', 'high', 'max'], defaultEffort: 'high', images: false}]);
  assert.deepEqual(await readModels({baseUrl: openrouter.url, key: 'x'}), [
    {id: 'openai/luna', name: 'openai/luna', window: 1050000, efforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'medium', images: true},
    {id: 'plain/model', name: 'plain/model', window: 1050000, efforts: [], images: false}]);
});

test('a list with names only, none at all and a server that is away', async t => {
  const names = await fakeProvider(t, undefined, {models: {data: [{id: 'a'}, {id: 5}, null]}});
  assert.deepEqual(await readModels({baseUrl: names.url, key: 'x'}), [{id: 'a', name: 'a', efforts: []}]);
  assert.equal(await readModels({baseUrl: (await fakeProvider(t)).url, key: 'x'}), null);
  assert.equal(await readModels({baseUrl: (await fakeProvider(t, undefined, {models: {hello: 1}})).url, key: 'x'}), null);
  await assert.rejects(readModels({baseUrl: 'http://127.0.0.1:9', key: 'x'}), {code: 'provider_unreachable'});
});

test('a key goes to no other host', async t => {
  const other = await fakeProvider(t, undefined, {models: DEEPSEEK}), server = createServer((_, res) => res.writeHead(302, {location: `${other.url}/models`}).end());
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(() => { server.closeAllConnections(); server.close(); });
  await assert.rejects(readModels({baseUrl: `http://127.0.0.1:${server.address().port}`, key: 'x'}), {code: 'provider_unreachable'});
});

test('a key is checked without a turn', async t => {
  const provider = await fakeProvider(t, undefined, {keys: ['good']});
  assert.deepEqual(await checkKey({baseUrl: provider.url, key: 'good'}), []);
  await assert.rejects(checkKey({baseUrl: provider.url, key: 'secret-bad'}), e => e.code === 'invalid_key' && !e.message.includes('secret-bad'));
  await assert.rejects(checkKey({baseUrl: 'http://x', key: 'x', fetch: async () => new Response('', {status: 404})}), {code: 'responses_api_missing'});
  await assert.rejects(checkKey({baseUrl: 'http://127.0.0.1:9', key: 'x'}), {code: 'provider_unreachable'});
  const [warning] = await checkKey({baseUrl: 'http://x', key: 'x', fetch: async () => new Response('', {status: 500})});
  assert.match(warning, /could not be checked/);
});

test('the configuration corrects the list and adds to it', () => {
  const found = [{id: 'a', name: 'A', window: 10, efforts: ['low'], defaultEffort: 'low', images: true}, {id: 'b', name: 'b', efforts: []}];
  assert.deepEqual(mergeModels(found, [{id: 'a', efforts: ['high', 'low'], images: false}, {id: 'c', window: 5}]), [
    {id: 'a', name: 'A', window: 10, efforts: ['low', 'high'], defaultEffort: 'low', images: false},
    {id: 'b', name: 'b', window: 128000, guessed: true, efforts: [], images: false},
    {id: 'c', name: 'c', window: 5, efforts: [], images: false}]);
  assert.deepEqual(mergeModels(null, undefined), []);
});

test('Codex takes a catalogue of many models, and the key is not in its arguments', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'catalog-')), base = await codexBase(dir), many = Array.from({length: 500}, (_, i) => ({id: `v/model-${i}`, name: `Model ${i}`, window: 1000 * (i + 1), efforts: i % 2 ? ['low', 'max'] : [], ...(i % 2 ? {defaultEffort: 'max'} : {}), images: i % 3 === 0}));
  const catalog = join(dir, 'catalog.json'), {models: [first, second]} = catalogOf(many, base);
  writeFileSync(catalog, JSON.stringify(catalogOf(many, base)));
  assert.deepEqual([first.slug, first.context_window, first.input_modalities, second.supported_reasoning_levels.map(e => e.effort), second.default_reasoning_level], ['v/model-0', 1000, ['text', 'image'], ['low', 'max'], 'max']);
  const flags = providerFlags({baseUrl: 'http://127.0.0.1:9/v1', name: 'A "quoted"\nname', catalog});
  const server = await startServer(t, {launch: () => ({flags, env: {PAPPAI_PROVIDER_KEY: 'k'}})});
  const models = await listModels(server);
  assert.deepEqual([models.length, models[0].id, models[1].efforts, models[1].defaultEffort], [500, 'v/model-0', ['low', 'max'], 'max']);
  assert.equal((await server.rpc('thread/start', {cwd: server.emptyDir})).thread.modelProvider, 'custom');
});

test('a key of any form is hidden in texts', () => {
  hide('abc.DEF-123+/=');
  assert.equal(redact('refused abc.DEF-123+/= at x, sk-1234567890'), 'refused *** at x, ***');
});
