import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { codexHome, fakeProvider, once, startServer } from './helpers.mjs';

const ask = async (server, threadId, text) => { const done = once(server, 'turn/completed', p => p.threadId === threadId); await server.rpc('turn/start', {threadId, input: [{type: 'text', text}], sandboxPolicy: {type: 'externalSandbox'}}); return (await done).turn; };

test('a thread runs with nothing of the main APP in it', async t => {
  const provider = await fakeProvider(t);
  const server = await startServer(t, {provider});
  const {thread} = await server.rpc('thread/start', {cwd: server.emptyDir, environments: []});
  assert.equal((await ask(server, thread.id, 'hi')).status, 'completed');
  const text = JSON.stringify(provider.requests[0]);
  assert.deepEqual(provider.requests[0].tools.map(x => x.name ?? x.type).sort(), ['exec_command', 'message_user', 'view_image', 'web_search', 'write_stdin']);
  assert.ok(!text.includes('skill-creator'));
  await assert.rejects(server.rpc('fs/readFile', {path: '/etc/passwd'}), /not configured/);
  await assert.rejects(server.rpc('command/exec', {command: ['id']}), /not configured/);
});

test('a server that dies fails the open requests and comes back', async t => {
  const provider = await fakeProvider(t, () => new Promise(() => {}));
  const server = await startServer(t, {provider, delays: [50]});
  const lost = once(server, 'lost');
  const pending = server.rpc('mock/none', {}, {timeoutMs: 5000}).catch(e => e);
  await pending;
  const {thread} = await server.rpc('thread/start', {cwd: server.emptyDir, environments: []});
  // As a session does: with its name Codex writes the thread down.
  await server.rpc('thread/name/set', {threadId: thread.id, name: '-'});
  await server.rpc('turn/start', {threadId: thread.id, input: [{type: 'text', text: 'hang'}]});
  const first = server.pid;
  process.kill(first, 'SIGKILL');
  const during = server.rpc('thread/read', {threadId: thread.id, includeTurns: false});
  await lost;
  assert.equal((await during.catch(e => ({code: e.code}))).code ?? 'answered', 'agent.provider_restarted');
  assert.equal((await server.rpc('thread/read', {threadId: thread.id, includeTurns: false})).thread.id, thread.id);
  assert.notEqual(server.pid, first);
});

test('a restart on purpose does its work while no server runs, also when that fails', async t => {
  const server = await startServer(t, {provider: await fakeProvider(t), delays: [60_000]}), first = server.pid, news = [];
  server.on('lost', () => news.push('lost')).on('back', () => news.push('back'));
  await server.restart(async () => { news.push(server.pid ?? 'none'); });
  await server.rpc('thread/list', {});
  assert.notEqual(server.pid, first);
  await assert.rejects(server.restart(async () => { throw new Error('disk'); }), /disk/);
  await server.rpc('thread/list', {});
  assert.deepEqual(news, ['lost', 'none', 'back', 'lost', 'back']);
});

test('a request without an answer ends in time, a refusal keeps its message', async t => {
  const server = await startServer(t, {provider: await fakeProvider(t)});
  process.kill(server.pid, 'SIGSTOP');
  await assert.rejects(server.rpc('thread/list', {}, {timeoutMs: 50}), {code: 'agent.provider_timeout'});
  process.kill(server.pid, 'SIGCONT');
  await assert.rejects(server.rpc('thread/read', {threadId: '01a2b3d6-1420-7213-a0ad-f0c114e3043b'}), e => e.code === 'agent.provider_error' && /01a2b3d6/.test(e.message));
});

test('stopping leaves no process behind', async t => {
  const server = await startServer(t, {provider: await fakeProvider(t)});
  const pid = server.pid;
  await server.stop();
  assert.ok(!readdirSync('/proc').includes(String(pid)) || readFileSync(`/proc/${pid}/stat`, 'utf8').includes(') Z'));
  await assert.rejects(server.rpc('thread/list', {}), {code: 'agent.provider_stopped'});
});

test('a question of the agent is refused instead of left open', async t => {
  const server = await startServer(t, {provider: await fakeProvider(t)});
  const replies = [];
  server.answer = m => replies.push(m);
  server.receive(JSON.stringify({id: 7, method: 'item/tool/requestUserInput', params: {}}));
  await new Promise(r => setTimeout(r, 10));
  assert.deepEqual(replies, [{id: 7, error: {code: -32601, message: 'Nobody can answer now. Ask in your reply and end the turn.'}}]);
});

test('a turn that asks the user ends all the same', async t => {
  const provider = await fakeProvider(t, (_, last) => last.includes('_output') ? {text: 'done'} : {call: {name: 'request_user_input', namespace: 'message_user', args: {questions: [{id: 'a', header: 'A', question: 'Which?', options: [{label: 'x', description: 'x'}, {label: 'y', description: 'y'}]}]}}});
  const server = await startServer(t, {provider});
  const {thread} = await server.rpc('thread/start', {cwd: server.emptyDir, environments: []});
  assert.equal((await ask(server, thread.id, 'hi')).status, 'completed');
  assert.equal(provider.requests.length, 2);
});

test('a refusal of the model fails the turn, not the APP', async t => {
  const provider = await fakeProvider(t, () => ({status: 400, message: 'bad thing'}));
  const server = await startServer(t, {provider});
  const {thread} = await server.rpc('thread/start', {cwd: server.emptyDir, environments: []});
  const turn = await ask(server, thread.id, 'hi');
  assert.equal(turn.status, 'failed');
  assert.match(turn.error.message, /bad thing/);
});
