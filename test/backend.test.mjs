import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { startBackend } from '../src/backend.mjs';
import { codexHome, signIn, withSignIn } from './helpers.mjs';
import { fakeProvider } from './provider.mjs';

/** Those of one home: the other test files run at the same time. */
const servers = home => readdirSync('/proc').filter(p => { try { return /^\d+$/.test(p) && readFileSync(`/proc/${p}/cmdline`, 'utf8').includes('app-server') && readFileSync(`/proc/${p}/environ`, 'utf8').includes(home); } catch { return false; } }).length;

test('a backend that does not start leaves no Codex behind', async () => {
  const home = codexHome();
  mkdirSync(join(home, 'sessions.sqlite'));
  for (let i = 0; i < 2; i++) await assert.rejects(startBackend({runtime: {}, home, publish: () => {}, limits: () => ({}), onStatus: () => {}, log: () => {}}));
  assert.equal(servers(home), 0);
});

test('two accounts change places, and the one that is signed out leaves nothing', async t => {
  const provider = await fakeProvider(t), home = codexHome(provider), news = [], auth = id => join(home, id ? `logins/${id}/codex` : 'codex');
  const start = async () => { const b = await startBackend({runtime: {}, home, publish: () => {}, limits: () => ({maxActiveTurns: 4, unboundDays: 30}), onStatus: () => news.push(1), log: () => {}}); t.after(() => b.stop().catch(() => {})); return b; };
  const used = async b => { await b.sessions.execute({input: 'x', settings: {project: {instructions: false, skills: false}, skills: []}, access: {mcpLease: null, mcp: [], pappai: false}}); return provider.auth; };
  withSignIn(home); signIn(auth(), 'key-a'); signIn(auth('a1'), 'key-b');
  writeFileSync(join(home, 'accounts.json'), JSON.stringify({selected: 'main', accounts: {main: {}, a1: {state: 'ok', label: 'b@example.org', plan: 'pro'}}}));
  let b = await start();
  assert.deepEqual((await b.accounts.list()).accounts, [{account: 'main', state: 'ok', selected: true}, {account: 'a1', label: 'b@example.org', plan: 'pro', state: 'ok'}]);
  assert.equal(await used(b), 'Bearer key-a');
  assert.deepEqual(await b.accounts.select({account: 'b@example.org'}), {state: 'ok'});
  assert.equal(await used(b), 'Bearer key-b');
  assert.ok(news.length > 0);
  // The APP ends while a switch waits, and makes it at its next start.
  const image = b.images.reserved(() => new Promise(() => {}));
  void image;
  assert.deepEqual(await b.accounts.select({account: 'main'}), {state: 'waiting', turns: 1});
  assert.deepEqual((await b.status()).switching, {turns: 1});
  await b.stop();
  b = await start();
  assert.deepEqual([await used(b), b.accounts.selected], ['Bearer key-a', 'main']);
  await b.accounts.logout({account: 'a1'});
  assert.deepEqual([(await b.accounts.list()).accounts.map(a => a.account), existsSync(join(home, 'logins', 'a1')), servers(home)], [['main'], false, 1]);
});

test('an APP that died between the moves of a switch puts the sign-in in its place', async t => {
  const provider = await fakeProvider(t);
  for (const [name, places] of Object.entries({'before them': {'': 'key-a', a1: 'key-b'}, 'between them': {main: 'key-a', a1: 'key-b'}, 'after them': {'': 'key-b', main: 'key-a'}})) {
    const home = codexHome(provider), at = id => join(home, id ? `logins/${id}/codex` : 'codex');
    withSignIn(home);
    for (const [id, key] of Object.entries(places)) signIn(at(id), key);
    writeFileSync(join(home, 'accounts.json'), JSON.stringify({selected: 'main', next: 'a1', moving: 'a1', accounts: {main: {state: 'ok'}, a1: {state: 'ok'}}}));
    const b = await startBackend({runtime: {}, home, publish: () => {}, limits: () => ({maxActiveTurns: 4, unboundDays: 30}), onStatus: () => {}, log: () => {}});
    t.after(() => b.stop().catch(() => {}));
    await b.sessions.execute({input: 'x', settings: {project: {instructions: false, skills: false}, skills: []}, access: {mcpLease: null, mcp: [], pappai: false}});
    assert.deepEqual([provider.auth, b.accounts.selected, existsSync(join(at('main'), 'auth.json')), existsSync(join(at('a1'), 'auth.json'))], ['Bearer key-b', 'a1', true, false], name);
    await b.stop();
  }
});

test('the models of Codex come with their efforts', async t => {
  const provider = await fakeProvider(t), b = await startBackend({runtime: {}, home: codexHome({provider}), publish: () => {}, limits: () => ({unboundDays: 30}), onStatus: () => {}, log: () => {}});
  t.after(() => b.stop({finish: true}));
  const models = await b.models();
  assert.ok(models.length > 0);
  for (const m of models) assert.ok(m.id && m.name && m.efforts.length && m.efforts.includes(m.defaultEffort), JSON.stringify(m));
  assert.equal(models.filter(m => m.isDefault).length, 1);
});

test('hidden models come after the others and say so', async t => {
  const provider = await fakeProvider(t), b = await startBackend({runtime: {}, home: codexHome({provider}), publish: () => {}, limits: () => ({unboundDays: 30}), onStatus: () => {}, log: () => {}});
  t.after(() => b.stop({finish: true}));
  const {data} = await b.server.rpc('model/list', {includeHidden: true}), hidden = data.filter(m => m.hidden && !m.modelSpecialty).map(m => m.model), models = await b.models();
  assert.ok(hidden.length > 0 && hidden.length < data.length, hidden.join());
  assert.deepEqual(models.filter(m => m.hidden).map(m => m.id), hidden);
  assert.deepEqual(models.slice(-hidden.length).map(m => m.id), hidden);
  assert.ok(models.every(m => m.hidden === true || !('hidden' in m)));
  assert.ok(models.filter(m => m.hidden).every(m => m.description.startsWith('Hidden by Codex.')));
});
