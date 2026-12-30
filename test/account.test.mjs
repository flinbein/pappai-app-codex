import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { Account } from '../src/account.mjs';
import { startServer } from './helpers.mjs';

// Signing in needs OpenAI, so its answers are played; without a provider the real server says that a sign-in is missing.
function played(answers) {
  const server = new EventEmitter(), asked = [];
  server.rpc = async (method, params) => { asked.push([method, params]); const a = answers[method]; if (a instanceof Error) throw a; return typeof a === 'function' ? a(params) : a ?? {}; };
  return Object.assign(server, {asked, version: '0.180.0', ready: Promise.resolve()});
}
const SIGNED_IN = {account: {type: 'chatgpt', email: 'me@example.org', planType: 'plus'}, requiresOpenaiAuth: true};

test('a new home asks for a sign-in', async t => {
  const server = await startServer(t);
  const account = new Account(server);
  assert.deepEqual(await account.status(), {state: 'login_required'});
  assert.match(server.version, /^0\.180\./);
  await assert.rejects(account.logout(), {code: 'not_logged_in'});
});

test('the sign-in gives an address and a code and ends with an event', async () => {
  let signed = false;
  const server = played({'account/login/start': {type: 'chatgptDeviceCode', loginId: 'L', verificationUrl: 'https://example.org/device', userCode: 'AB-12'}, 'account/read': () => signed ? SIGNED_IN : {account: null, requiresOpenaiAuth: true}});
  const account = new Account(server, {now: () => 0}), changes = [];
  account.onChange(s => changes.push(s));
  assert.deepEqual(await account.start(), {url: 'https://example.org/device', userCode: 'AB-12', expiresAt: '1970-01-01T00:15:00.000Z'});
  assert.deepEqual(server.asked[0], ['account/login/start', {type: 'chatgptDeviceCode'}]);
  assert.equal((await account.status()).state, 'login_required');
  signed = true;
  server.emit('account/login/completed', {loginId: 'L', success: true, error: null});
  await new Promise(r => setTimeout(r, 5));
  assert.deepEqual(changes, [{state: 'ok', label: 'me@example.org', plan: 'plus'}]);
});

test('a sign-in that failed is reported without details of the provider', async () => {
  const server = played({'account/login/start': {loginId: 'L', verificationUrl: 'u', userCode: 'c'}, 'account/read': {account: null, requiresOpenaiAuth: true}});
  const account = new Account(server), changes = [];
  account.onChange(s => changes.push(s));
  await account.start();
  server.emit('account/login/completed', {loginId: 'L', success: false, error: 'eyJhbGciOi.J9.secret'});
  await new Promise(r => setTimeout(r, 5));
  assert.deepEqual(changes, [{state: 'login_required', error: 'The sign-in failed or ran out of time'}]);
});

test('an expired sign-in is a state of its own until the next one', async () => {
  const server = played({'account/read': SIGNED_IN});
  const account = new Account(server);
  account.expired();
  assert.equal((await account.status()).state, 'expired');
  server.emit('account/login/completed', {loginId: null, success: true, error: null});
  await new Promise(r => setTimeout(r, 5));
  assert.equal((await account.status()).state, 'ok');
});

test('a sign-in that OpenAI has taken back is expired', async () => {
  const account = new Account(played({'account/read': new Error('Your access token could not be refreshed. Please log out and sign in again.')}));
  assert.deepEqual(await account.status(), {state: 'expired'});
  await assert.rejects(new Account(played({'account/read': new Error('other')})).status(), /other/);
});

test('a sign-in is remembered until its end, and the end of an earlier one does not count', async () => {
  let n = 0;
  const server = played({'account/login/start': () => ({loginId: `L${++n}`, verificationUrl: 'u', userCode: `C${n}`}), 'account/read': {account: null, requiresOpenaiAuth: true}});
  const account = new Account(server), end = async (loginId, success) => { server.emit('account/login/completed', {loginId, success, error: null}); await new Promise(r => setTimeout(r, 5)); };
  assert.equal(account.signIn, null);
  await account.start(); await account.start();
  await end('L1', false);
  assert.equal(account.signIn.userCode, 'C2');
  await end('L2', false);
  assert.match(account.signIn.error, /failed or ran out of time/);
  await account.start();
  await account.cancel();
  assert.deepEqual(server.asked.at(-1), ['account/login/cancel', {loginId: 'L3'}]);
  await end('L3', false);
  assert.equal(account.signIn, null, 'it was cancelled, not failed');
  await account.start();
  await end('L4', true);
  assert.equal(account.signIn, null);
  await account.start();
  server.emit('lost');
  assert.match(account.signIn.error, /restarted/);
});

test('a sign-in without a network says what is missing', async () => {
  const failed = new Error('failed to request device code: error sending request for url'), server = played({'account/login/start': failed});
  const start = (online, allowed) => new Account(server, {online: () => online, networkAllowed: async () => allowed}).start();
  await assert.rejects(start(false, false), e => e.code === 'no_network' && e.message.includes('{"network":true}') && /restart/i.test(e.message));
  await assert.rejects(start(false, true), e => e.code === 'no_network' && !e.message.includes('{"network":true}') && /restart/i.test(e.message));
  await assert.rejects(start(true, true), failed);
});
