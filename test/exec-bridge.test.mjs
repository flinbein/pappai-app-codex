import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { connect } from 'node:net';
import test from 'node:test';
import WebSocket from 'ws';
import { ExecBridge, launchInLease } from '../src/exec-bridge.mjs';
import { codexBinary } from '../src/server.mjs';
import { fakeProvider, once, startServer } from './helpers.mjs';

// Only the processes of this file: the others run beside it.
const execServers = () => readdirSync('/proc').filter(d => /^\d+$/.test(d)).filter(d => {
  try {
    const [state, parent] = readFileSync(`/proc/${d}/stat`, 'utf8').split(') ')[1].split(' ');
    return state !== 'Z' && Number(parent) === process.pid && readFileSync(`/proc/${d}/cmdline`, 'utf8').split('\0')[1] === 'exec-server';
  } catch { return false; }
}).map(Number);
const until = async (fn, ms = 5000) => { for (const end = Date.now() + ms; Date.now() < end; await new Promise(r => setTimeout(r, 20))) if (await fn()) return true; return false; };

async function world(t, options = {}) {
  const provider = await fakeProvider(t, (_, last) => last.includes('_output') ? {text: 'done'} : {call: {name: 'exec_command', args: {cmd: 'echo "[$SESSION]"', yield_time_ms: 3000}}});
  const server = await startServer(t, {provider});
  const launched = [];
  const bridge = new ExecBridge(server, {launch: s => { launched.push(s.session); return {command: codexBinary(), args: ['exec-server', '--listen', 'stdio'], env: {PATH: process.env.PATH, HOME: '/tmp', SESSION: s.session}}; }, ...options});
  t.after(() => bridge.stop());
  const start = async () => {
    const env = await bridge.open({lease: 'L', cwd: '/tmp'});
    const {thread} = await server.rpc('thread/start', {cwd: server.emptyDir, environments: []});
    env.bind(thread.id);
    return {env, id: thread.id};
  };
  const ask = async ({env, id}) => {
    const done = once(server, 'turn/completed', p => p.threadId === id), t0 = performance.now();
    // As Sessions does: a session at work is not idle.
    env.busy(true);
    await env.ensure();
    await server.rpc('turn/start', {threadId: id, input: [{type: 'text', text: 'go'}], environments: [env.selection], sandboxPolicy: {type: 'externalSandbox'}});
    const started = performance.now() - t0;
    const {turn} = await done;
    env.busy(false);
    return {status: turn.status, started, output: /\[[\w-]*\]/.exec(JSON.stringify(provider.requests.at(-1).input.at(-1)))?.[0]};
  };
  return {provider, server, bridge, launched, start, ask};
}

test('a command of the agent runs in the process of its session, which knows the session', async t => {
  const w = await world(t);
  const [a, b] = [await w.start(), await w.start()];
  assert.equal((await w.ask(a)).output, `[${a.id}]`);
  assert.equal((await w.ask(b)).output, `[${b.id}]`);
  assert.deepEqual(w.launched.sort(), [a.id, b.id].sort());
});

test('a process that was killed does not hold the next turn', async t => {
  const w = await world(t);
  const s = await w.start();
  await w.ask(s);
  for (const pid of execServers()) process.kill(pid, 'SIGKILL');
  const next = await w.ask(s);
  assert.deepEqual([next.status, next.output], ['completed', `[${s.id}]`]);
  assert.ok(next.started < 5000, `${next.started} ms`);
});

test('a process that was lost long before the next turn does not hold it', async t => {
  const w = await world(t);
  const s = await w.start();
  await w.ask(s);
  for (const pid of execServers()) process.kill(pid, 'SIGKILL');
  // Codex comes back once, finds a process that does not know it, and gives up.
  await new Promise(r => setTimeout(r, 1500));
  const next = await w.ask(s);
  assert.deepEqual([next.status, next.output], ['completed', `[${s.id}]`]);
  assert.ok(next.started < 5000, `${next.started} ms`);
});

test('an idle session keeps no process and wakes up for a turn', async t => {
  const w = await world(t, {idleMs: 200});
  const s = await w.start();
  await w.ask(s);
  assert.ok(await until(() => execServers().length === 0), 'the process is still there');
  await new Promise(r => setTimeout(r, 1500));
  assert.equal(execServers().length, 0, 'a reconnection started it again');
  const next = await w.ask(s);
  assert.equal(next.output, `[${s.id}]`);
  assert.ok(next.started < 2000, `${next.started} ms`);
});

test('the server is told about the sessions again after its restart', async t => {
  const w = await world(t);
  const s = await w.start();
  await w.ask(s);
  const back = once(w.server, 'back');
  process.kill(w.server.pid, 'SIGKILL');
  await back;
  await w.server.rpc('thread/resume', {threadId: s.id, excludeTurns: true});
  assert.equal((await w.ask(s)).output, `[${s.id}]`);
});

test('nobody else can connect, and a closed session has no process', async t => {
  const w = await world(t);
  const s = await w.start();
  await w.ask(s);
  const refused = headers => new Promise(r => { const ws = new WebSocket(s.env.url, {headers}); ws.on('error', e => r(e.message)); ws.on('open', () => r('open')); });
  assert.match(await refused({}), /401/);
  assert.match(await refused({authorization: 'Bearer x'}), /401/);
  s.env.close();
  assert.ok(await until(() => execServers().length === 0));
});

test('the process gets the lease and the program, not the folders of this APP', () => {
  const {command, args} = launchInLease({lease: 'LEASE', session: 'S', binary: '/app/x/bin/codex'});
  assert.deepEqual([command, ...args], ['pappai', '--as', 'LEASE', '--tag', 'session=S', 'run', '--rpc', '--forward-holder', '/app/x/bin:/run/codex:ro', '/run/codex/codex', 'exec-server', '--listen', 'stdio']);
});

test('a sandbox that cannot start refuses the turn, however soon it is asked', async t => {
  const w = await world(t, {launch: () => ({command: '/bin/sh', args: ['-c', 'sleep 0.15; echo \'{"code":"pappai.permission_denied"}\' >&2; exit 1'], env: {}})});
  for (const ms of [0, 60, 120, 300]) {
    const s = await w.start();
    await new Promise(r => setTimeout(r, ms));
    await assert.rejects(s.env.ensure(), {code: 'agent.environment_failed', message: /pappai\.permission_denied/}, `${ms} ms`);
    s.env.close();
  }
});

test('a turn waits until Codex itself has the environment', async t => {
  const provider = await fakeProvider(t), server = await startServer(t, {provider});
  // The process says something at once, and its answer to Codex comes later.
  const slow = `const c = require('child_process').spawn(process.argv[1], ['exec-server', '--listen', 'stdio'], {stdio: ['pipe', 'pipe', 'inherit']});
    console.log('{"method":"early","params":{}}'); process.stdin.pipe(c.stdin); c.stdout.on('data', d => setTimeout(() => process.stdout.write(d), 300)); process.on('SIGTERM', () => { c.kill(); process.exit(); });`;
  const exec = new ExecBridge(server, {log: () => {}, launch: () => ({command: process.execPath, args: ['-e', slow, codexBinary()], env: {PATH: process.env.PATH, HOME: '/tmp'}})});
  t.after(() => exec.stop());
  const env = await exec.open({lease: 'L', cwd: '/tmp'});
  env.bind('s');
  await env.ensure();
  assert.equal((await server.rpc('environment/status', {environmentId: env.selection.environmentId})).status, 'ready');
});

test('a connection to a closed session that breaks harms nobody', async t => {
  const w = await world(t), {env} = await w.start(), {port, pathname} = new URL(env.url);
  env.close();
  for (let i = 0; i < 20; i++) {
    const socket = connect(Number(port), '127.0.0.1');
    socket.on('error', () => {});
    await new Promise(r => socket.once('connect', r));
    socket.write(`GET ${pathname} HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: AAAAAAAAAAAAAAAAAAAAAA==\r\n\r\n`);
    // Data after the answer makes the break an error of the socket, not its end.
    await new Promise(r => socket.once('data', r));
    socket.resetAndDestroy();
  }
  await new Promise(r => setTimeout(r, 50));
  assert.equal((await w.ask(await w.start())).status, 'completed');
});
