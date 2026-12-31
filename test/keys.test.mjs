// Accounts with a key: at another provider, and at OpenAI beside a subscription.
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { startBackend } from '../src/backend.mjs';
import { keyModels } from '../src/provider.mjs';
import { codexHome, signIn, withSignIn } from './helpers.mjs';
import { fakeProvider } from './provider.mjs';

const A = 'abc.DEF/first-0001', B = 'abc.DEF/second-0002';
const MODELS = {data: [{id: 'm', context_window: 1000000, effort: {supported_levels: ['low', 'high'], default_level: 'high'}, input_modalities: ['text']}, {id: 'n', context_window: 200000}]};
const ACCESS = {mcpLease: null, mcp: [], pappai: false}, SETTINGS = {project: {instructions: false, skills: false}, skills: []};
const ask = (b, settings = {}) => b.sessions.execute({input: 'x', settings: {...SETTINGS, ...settings}, access: ACCESS});

async function world(t, {models = MODELS, keys = [A, B], answer, configured, home = codexHome(), stub, ...options} = {}) {
  const w = {home, provider: stub ?? await fakeProvider(t, answer, {models, keys}), logs: [], news: []};
  w.start = async () => {
    const b = w.b = await startBackend({runtime: {}, home, publish: (_, name, data) => w.news.push([name, data]), limits: () => ({maxActiveTurns: 4, maxSessionSize: 2e8, unboundDays: 30}), onStatus: s => w.news.push(['status', s]), log: m => w.logs.push(m),
      provider: {baseUrl: w.provider.url, name: 'Stub', ...(configured ? {models: configured} : {})}, ...options});
    t.after(() => b.stop().catch(() => {}));
    return b;
  };
  await w.start();
  return w;
}

test('without a key nobody is signed in, though Codex would not mind', async t => {
  const {b} = await world(t);
  assert.equal((await b.status()).state, 'login_required');
  assert.deepEqual([(await b.accounts.list()).accounts, await b.models(), b.account.start], [[], [], undefined]);
});

test('a key signs in, another one takes its place, and the key shows nowhere', async t => {
  const w = await world(t), {b, provider, home} = w;
  assert.deepEqual(await b.accounts.loginWithKey({key: A, model: 'm'}), {account: 'main', selected: true, state: 'ok'});
  assert.equal((await b.status()).state, 'ok');
  assert.deepEqual(await ask(b, {model: 'm'}), {output: 'ok'});
  assert.deepEqual([provider.auth, provider.requests.at(-1).model], [`Bearer ${A}`, 'm']);
  assert.deepEqual((await b.models()).map(m => [m.id, m.efforts, m.isDefault]), [['m', ['low', 'high'], true], ['n', [], false]]);
  const {account} = await b.accounts.loginWithKey({key: B, model: 'n'});
  await b.accounts.select({account});
  await ask(b, {model: 'n'});
  assert.equal(provider.auth, `Bearer ${B}`);
  const at = join(home, 'logins', account, 'key'), pid = b.server.pid;
  assert.equal(statSync(at).mode & 0o777, 0o600);
  assert.ok(!readFileSync(`/proc/${pid}/cmdline`, 'utf8').includes('abc.DEF'));
  assert.ok(!JSON.stringify([w.logs, w.news, await b.status(), await b.accounts.list(), readFileSync(join(home, 'accounts.json'), 'utf8')]).includes('abc.DEF'));
  // After a restart it is still the one in use.
  await b.stop();
  await ask(await w.start(), {model: 'n'});
  assert.equal(provider.auth, `Bearer ${B}`);
  await w.b.accounts.logout({account});
  assert.deepEqual([existsSync(at), (await w.b.status()).state, readFileSync(`/proc/${w.b.server.pid}/environ`, 'utf8').includes('abc.DEF')], [false, 'login_required', false]);
});

test('an account needs a key that works and a model that is there', async t => {
  const {b, home} = await world(t), fails = (input, code) => assert.rejects(b.accounts.loginWithKey(input), code);
  await fails({key: 'wrong-key-0000', model: 'm'}, {code: 'invalid_key'});
  await fails({key: A}, {code: 'model_required', data: {path: '/model', models: ['m', 'n'], total: 2}});
  await fails({key: A, model: 'x'}, {code: 'model_not_found'});
  assert.deepEqual([(await b.accounts.list()).accounts, existsSync(join(home, 'logins', 'main', 'key'))], [[], false]);
  await b.accounts.loginWithKey({key: A, model: 'm'});
  await assert.rejects(b.accounts.settings({account: 'main', model: null}), {code: 'model_required'});
  await assert.rejects(b.accounts.settings({account: 'main', model: 'x'}), {code: 'model_not_found'});
});

test('a key that is refused in a turn can be replaced, and the session goes on', async t => {
  const w = await world(t), {b, provider} = w;
  await b.accounts.loginWithKey({key: A, model: 'm'});
  provider.keys = [B];
  await assert.rejects(ask(b, {model: 'm'}), e => !e.message.includes('abc.DEF'));
  const status = await b.status();
  assert.deepEqual([status.state, /key/.test(status.hint)], ['expired', true]);
  await b.accounts.loginWithKey({account: 'main', key: B});
  assert.equal((await b.status()).state, 'ok');
  await ask(b, {model: 'm'});
});

test('an empty balance and a missing API are told in plain words, and nobody is signed out', async t => {
  let status = 402;
  const {b} = await world(t, {answer: () => ({status, message: 'Insufficient Balance'})});
  await b.accounts.loginWithKey({key: A, model: 'm'});
  await assert.rejects(ask(b, {model: 'm'}), /balance.*used up/i);
  status = 404;
  await assert.rejects(ask(b, {model: 'm'}), /Responses API/);
  assert.equal((await b.status()).state, 'ok');
});

test('without the list of the provider the last one is used, or the one of the configuration', async t => {
  const w = await world(t, {configured: [{id: 'own', window: 5000}]});
  await w.b.accounts.loginWithKey({key: A, model: 'm'});
  await w.b.stop();
  w.provider.models = 500;
  assert.deepEqual((await (await w.start()).models()).map(m => m.id), ['m', 'n', 'own']);
  const other = await world(t, {models: 404, configured: [{id: 'own', window: 5000}]});
  await other.b.accounts.loginWithKey({key: A, model: 'own'});
  assert.deepEqual((await other.b.models()).map(m => m.id), ['own']);
  assert.deepEqual(await ask(other.b, {model: 'own'}), {output: 'ok'});
});

test('a model whose window nobody tells says so', async t => {
  const {b} = await world(t, {models: {data: [{id: 'm'}]}});
  await b.accounts.loginWithKey({key: A, model: 'm'});
  assert.match((await b.models())[0].description, /window is not known/);
});

test('a key of OpenAI works beside a sign-in of Codex', async t => {
  const provider = await fakeProvider(t, undefined, {keys: ['key-a', A, B]}), home = codexHome(provider);
  withSignIn(home); signIn(join(home, 'codex'), 'key-a');
  const {b} = await world(t, {home, stub: provider, provider: undefined, openai: provider.url});
  await assert.rejects(b.accounts.loginWithKey({key: 'wrong-key-0000'}), {code: 'invalid_key'});
  const {account} = await b.accounts.loginWithKey({key: A, label: 'api'});
  await ask(b);
  assert.equal(provider.auth, 'Bearer key-a');
  await b.accounts.select({account: 'api'});
  await ask(b);
  assert.equal(provider.auth, `Bearer ${A}`);
  await b.accounts.loginWithKey({account, key: B});
  await ask(b);
  assert.equal(provider.auth, `Bearer ${B}`);
  await b.accounts.select({account: 'main'});
  await ask(b);
  assert.equal(provider.auth, 'Bearer key-a');
  assert.ok(!readdirSync(join(home, 'logins', account)).includes('key'));
});

test('the model of the key in use is taken, also after a switch', async t => {
  const {b, provider} = await world(t), used = async () => { await ask(b); return provider.requests.at(-1).model; };
  await b.accounts.loginWithKey({key: A, model: 'm'});
  assert.equal(await used(), 'm');
  await b.accounts.loginWithKey({key: B, model: 'n', label: 'two'});
  await b.accounts.select({account: 'two'});
  assert.equal(await used(), 'n');
  await b.accounts.settings({account: 'two', model: 'm'});
  assert.equal(await used(), 'm');
  // The provider takes it off its list.
  provider.models = {data: [{id: 'n'}]};
  await b.accounts.select({account: 'main'});
  await assert.rejects(ask(b), {code: 'model_not_found', message: /"m"/});
});

test('the models for a key can be seen before it is kept', async t => {
  const {url} = await fakeProvider(t, undefined, {models: MODELS, keys: [A]}), look = key => keyModels({provider: {baseUrl: url, models: [{id: 'own'}]}, key});
  assert.deepEqual((await look(` ${A}\n`)).map(m => m.id), ['m', 'n', 'own']);
  for (const key of ['wrong-key-0000', 'two words', '']) await assert.rejects(look(key), {code: 'invalid_key'});
});

test('other models in the configuration reach Codex after the running turns', async t => {
  const w = await world(t), {b, provider} = w, config = {baseUrl: provider.url, name: 'Stub'};
  // Without a key there is nothing to restart.
  await b.reconfigure({...config, models: [{id: 'early'}]});
  await b.accounts.loginWithKey({key: A, model: 'early'});
  const {pid} = b.server;
  await b.reconfigure({...config, models: [{id: 'early'}, {id: 'late', window: 5000}]});
  assert.notEqual(b.server.pid, pid);
  await ask(b, {model: 'late'});
  assert.equal(provider.requests.at(-1).model, 'late');
});
