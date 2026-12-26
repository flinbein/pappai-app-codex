import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { SessionIndex } from '@flinbein/pappai-agent-kit/sessions';
import { ExecBridge } from '../src/exec-bridge.mjs';
import { McpGateway } from '../src/mcp-gateway.mjs';
import { createProject } from '../src/project.mjs';
import { codexBinary } from '../src/server.mjs';
import { Sessions } from '../src/sessions.mjs';
import { codexHome, fakeProvider, once, startServer } from './helpers.mjs';

const ACCESS = {mcpLease: null, mcp: [], pappai: false}, ON = {instructions: true, skills: true};
const kind = path => statSync(path).isDirectory() ? 'directory' : 'file';
const refuse = e => { throw Object.assign(new Error(e.code), {code: 'pappai.not_found'}); };
const files = {stat: async path => { try { return {type: kind(path)}; } catch (e) { return refuse(e); } }, list: async path => { try { return {entries: readdirSync(path).map(name => ({name}))}; } catch (e) { return refuse(e); } }, close: () => {}};

async function world(t) {
  const dir = mkdtempSync(join(tmpdir(), 'project-'));
  const put = (path, text) => { mkdirSync(dirname(join(dir, path)), {recursive: true}); writeFileSync(join(dir, path), text); };
  const skill = (path, mark) => put(`${path}/SKILL.md`, `---\nname: ${path.split('/').at(-1)}\ndescription: ${mark}\n---\nBODY_${mark}`);
  put('.git/HEAD', ''); put('AGENTS.md', 'M_ROOT_AGENTS'); put('CLAUDE.md', 'M_ROOT_CLAUDE'); put('sub/CLAUDE.md', 'M_SUB_CLAUDE');
  skill('.agents/skills/a', 'M_AGENTS_A'); skill('sub/.agents/skills/a', 'M_SUB_A'); skill('.claude/skills/b', 'M_CLAUDE_B'); skill('.claude/skills/a', 'M_CLAUDE_A'); skill('more/c', 'M_MORE_C');
  const provider = await fakeProvider(t, (_, last) => last.includes('_output') ? {text: 'read'} : last.includes('read the skill') ? {call: {name: 'exec_command', args: {cmd: `cat ${dir}/.claude/skills/b/SKILL.md`, yield_time_ms: 3000}}} : {text: 'ok'});
  const home = codexHome(provider), server = await startServer(t, {provider, home});
  const index = new SessionIndex(join(home, 'sessions.sqlite'));
  const exec = new ExecBridge(server, {log: () => {}, launch: () => ({command: codexBinary(), args: ['exec-server', '--listen', 'stdio'], env: {PATH: process.env.PATH, HOME: '/tmp'}})}), gateway = new McpGateway();
  const sessions = new Sessions({server, index, exec, gateway, limits: () => ({maxSessionSize: 1e9, maxActiveTurns: 4}), publish: () => {}, readLease: async () => {}, project: createProject({open: async () => files})});
  t.after(async () => { await sessions.stop(); await Promise.all([exec.stop(), gateway.stop()]); index.close(); });
  const create = settings => sessions.create({lease: 'L', access: ACCESS, settings: {project: ON, skills: [], cwd: join(dir, 'sub'), ...settings}});
  const run = (session, input = 'x') => sessions.run(index.get(session), {input, access: ACCESS});
  const marks = () => [...new Set(JSON.stringify(provider.requests.at(-1)).match(/M_[A-Z]+(_\w+)?/g))].sort();
  return {dir, home, server, index, sessions, provider, create, run, marks, put, skill};
}

test('the model gets the instructions and every skill once, also after a restart', async t => {
  const w = await world(t);
  const {session} = await w.create({skills: [join(w.dir, 'more')]});
  const all = ['M_CLAUDE_B', 'M_MORE_C', 'M_ROOT_AGENTS', 'M_SUB_A', 'M_SUB_CLAUDE'];
  await w.run(session);
  assert.deepEqual(w.marks(), all);
  const back = once(w.server, 'back');
  process.kill(w.server.pid, 'SIGKILL');
  await back;
  const read = await w.run(session, 'read the skill');
  assert.equal(read.output, 'read', JSON.stringify([read, w.provider.requests.at(-1).input.at(-1)]));
  assert.ok(JSON.stringify(w.provider.requests.at(-1).input.at(-1)).includes('BODY_M_CLAUDE_B'));
  const {session: fork} = await w.sessions.fork(w.index.get(session), {access: ACCESS});
  await w.run(fork);
  assert.deepEqual(w.marks().filter(m => !m.startsWith('M_CLAUDE_B')), all.filter(m => m !== 'M_CLAUDE_B'));
});

test('instructions and skills are switched off apart', async t => {
  const w = await world(t);
  const see = async settings => { await w.run((await w.create(settings)).session); return w.marks(); };
  assert.deepEqual(await see({project: {instructions: false, skills: true}}), ['M_CLAUDE_B', 'M_SUB_A']);
  assert.deepEqual(await see({project: {instructions: true, skills: false}}), ['M_ROOT_AGENTS', 'M_SUB_CLAUDE']);
  assert.deepEqual(await see({project: {instructions: false, skills: false}, skills: [join(w.dir, 'more')]}), ['M_MORE_C']);
  assert.deepEqual(await see({project: {instructions: false, skills: false}}), []);
});

// The folder of Codex itself is private to the APP and empty; what its owner puts there does count for every session.
test('files of the main APP never reach the model', async t => {
  const w = await world(t);
  for (const [path, text] of [['AGENTS.md', 'M_LEAK_1'], ['empty/AGENTS.md', 'M_LEAK_2'], ['empty/CLAUDE.md', 'M_LEAK_3']]) writeFileSync(join(w.home, path), text);
  for (const base of ['.codex/skills/z', 'empty/.agents/skills/x', '.agents/skills/v']) {
    mkdirSync(join(w.home, base), {recursive: true});
    writeFileSync(join(w.home, base, 'SKILL.md'), `---\nname: ${base.at(-1)}\ndescription: M_LEAK_${base.at(-1)}\n---\n`);
  }
  await w.run((await w.create({})).session);
  assert.deepEqual(w.marks().filter(m => m.startsWith('M_LEAK')), []);
  assert.ok(!JSON.stringify(w.provider.requests.at(-1)).includes('skill-creator'));
});

test('a folder that the lease does not open is a warning of create', async t => {
  const w = await world(t);
  const made = await w.create({skills: ['/none']});
  assert.deepEqual(made.warnings, [{path: '/none', code: 'pappai.not_found'}]);
  await assert.rejects(w.create({cwd: '/none'}), {code: 'invalid_input'});
});
