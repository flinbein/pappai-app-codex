// The APP with the account, its profiles and their callers in a real controller.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import nodeTest from 'node:test';
import { listenAdminSocket, serveConnections } from '../src/admin-socket.ts';
import { appWorld } from './apps-helpers.ts';
// @ts-ignore: comes with the package
import { fakeProvider, providerConfig } from '/workspace/pkgs/tests/provider.mjs';

// Every container runs its share of the tests.
const [shard, shards] = (process.env.SHARD ?? '1/1').split('/').map(Number);
let count = 0;
export const test = (name, ...rest) => { if (count++ % shards === shard - 1) nodeTest(name, ...rest); };
export const PKGS = '/workspace/pkgs';
export const sleep = ms => new Promise(r => setTimeout(r, ms));
export async function until(what, fn, ms = 15_000) { for (const end = Date.now() + ms; Date.now() < end; await sleep(20)) { const v = await fn(); if (v) return v; } throw new Error(`timeout: ${what}`); }

/** generator: the APPs draw images with a stand-in. models, keys: of the stand-in for a provider; with keys the APPs know of it only from their configuration. */
export async function world(t, {answer, generator = false, models, keys} = {}) {
  const w = appWorld(), dir = mkdtempSync('/workspace/data/test-');
  chmodSync(dir, 0o755);
  const key = (path, access) => ({origin: '~', key: 'workspace', path, access});
  const provider = await fakeProvider(t, answer ?? ((_, last) => {
    if (last.includes('_output')) return {text: 'ran'};
    const text = JSON.parse(last).content?.at(-1).text ?? '';
    if (text.startsWith('run ')) return {call: {name: 'exec_command', args: {cmd: text.slice(4), yield_time_ms: 20_000}}};
    if (text.startsWith('tool ')) return {call: {name: 'whoami', namespace: text.slice(5)}};
    return {text: `re:${text}`};
  }), {models, keys});
  mkdirSync('/run/pappai-admin', {recursive: true});
  const server = await listenAdminSocket('/run/pappai-admin/rpc.sock', w.ctx), apps = [];
  t.after(async () => { for (const id of apps) { try { w.ctx.apps.stop(id); } catch { /* stopped */ } } w.stopAll(); server.close(); await sleep(300); });
  const must = r => { assert.ok(r && !r.error, JSON.stringify(r?.error ?? 'no answer')); return r.result; };
  const own = async (node, method, input = {}) => must(await w.owner.call(node, method, input));

  /** An APP set up from the package, with a folder of its own. */
  const codex = async (name, {permissions = [], config} = {}) => {
    mkdirSync(join(dir, name));
    const id = w.ctx.tree.create('~', 'app', {name, permissions, files: {open: [], keys: {code: key('/pkgs', 'R'), home: key(`/data/${basename(dir)}/${name}`, 'RW')}}, env: {vars: {HOME: [{$key: 'home'}], ...(generator ? {NODE_OPTIONS: `--import ${PKGS}/tests/fake-generator.mjs`} : {})}}}).id;
    apps.push(id);
    const folder = join(dir, name, '.pappai-codex', id, 'codex');
    mkdirSync(folder, {recursive: true});
    if (!keys) writeFileSync(join(folder, 'config.toml'), providerConfig(provider));
    const setup = await new Promise(resolve => execFile('pappai', ['setup', id, '--', 'node', `${PKGS}/node_modules/@flinbein/pappai-app-codex/bin/setup.mjs`], (e, out, err) => resolve({code: e ? e.code : 0, err})));
    assert.equal(setup.code, 0, setup.err);
    await own(id, '$.lifecycle.start');
    if (config) await own(id, 'agent.config.set', {config});
    return id;
  };
  const main = async (permissions = [], name = 'main') => {
    const id = await codex(name, {permissions: [{network: true}, {node: '.', events: ['agent.status.changed', 'account.**']}, {node: true, lease: true}, ...permissions]});
    await own(id, 'agent.config.set', {config: {account: 'self'}});
    return id;
  };
  /** A main APP that works with the stand-in as another provider and is signed in with a key. */
  const keyed = async (key, model) => {
    const id = await codex('main', {permissions: [{network: true}, {node: '.', events: ['agent.status.changed', 'account.**']}, {node: true, lease: true}], config: {provider: {baseUrl: provider.url, name: 'Stand-in'}}});
    await own(id, 'codex.accounts.login', {key, model});
    return id;
  };
  /** A profile of the main APP. */
  const profile = async (name, mainId, {permissions = [], ...config} = {}) => {
    const id = await codex(name, {permissions: [{node: mainId, lease: true}, ...permissions]});
    const {id: lease} = await own(`${mainId}/+`, '$.new.lease', {name, to: [id], rpc: [{node: mainId, methods: 'account.**', events: ['agent.status.changed', 'account.**']}]});
    const set = await own(id, 'agent.config.set', {config: {account: {lease}, ...config}});
    return {id, lease, warnings: set.warnings};
  };
  /** Somebody with a folder who lends it to an APP. */
  const caller = async (name, app, {network = false, rights = [], lease = {}} = {}) => {
    const project = join(dir, name);
    mkdirSync(project);
    const id = w.ctx.tree.create('~', 'user', {name, account: name, permissions: [{node: app, methods: ['agent.**', 'codex.imagegen', 'codex.terminal'], events: 'agent.**', lease: true}, ...(network ? [{network: true}] : []), ...rights], files: {open: [], keys: {project: key(`/data/${basename(dir)}/${name}`, 'RW')}}}).id;
    const c = w.open(id);
    const {id: leaseId} = must(await c.call(`${id}/+`, '$.new.lease', {name: 'session', to: [app], delegate: 1, exec: true, rpc: [], files: true, ...lease}));
    must(await c.req('subscriptions.add', {subscriptions: [{id: 's', node: app}]}));
    const call = async (method, input = {}) => must(await c.call(app, method, input));
    const events = event => c.out.filter(m => m.method === '$.event' && (!event || m.params.name === event)).map(m => m.params);
    const create = async (input = {}) => (await call('agent.session.create', {lease: leaseId, settings: {cwd: project}, ...input})).session;
    /** A call with the program, for the streams: {child, end: Promise<{code, out, err}>}. */
    const cli = async (method, input, ...streams) => {
      const path = join('/run/pappai-admin', `${id}.sock`), socket = createServer();
      serveConnections(socket, w.ctx, {nodeId: id, owner: false});
      await new Promise(r => socket.listen(path, r));
      const child = spawn('pappai', ['--socket', path, 'call', app, method, JSON.stringify(input), ...streams.map(s => `--${s}`)]), out = [], err = [];
      child.stdout.on('data', d => out.push(d)); child.stderr.on('data', d => err.push(d)); child.stdin.on('error', () => {});
      if (!streams.includes('stdin')) child.stdin.end();
      return {child, end: new Promise(r => child.on('close', code => { socket.close(); r({code, out: String(Buffer.concat(out)), err: String(Buffer.concat(err))}); }))};
    };
    return {id, conn: c, project, lease: leaseId, cli, call, create, events, raw: (method, input = {}) => c.call(app, method, input), run: (session, input) => call('agent.session.run', {session, input})};
  };
  /** What the last command of the agent printed. */
  const printed = () => JSON.stringify(provider.requests.at(-1).input.at(-1));
  return {...w, dir, provider, own, must, codex, main, keyed, profile, caller, printed};
}
