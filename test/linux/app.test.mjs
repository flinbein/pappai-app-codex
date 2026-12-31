// Runs inside the controller's test image (see run.sh): the packages as installed, in the real sandboxes.
import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PKGS, sleep, test, until, world } from './codex-world.ts';

test('MAIN, a profile and a caller: a session from its start to its end', async t => {
  const w = await world(t), main = await w.main(), p = await w.profile('p', main);
  assert.deepEqual(p.warnings, []);
  const status = await w.own(p.id, 'agent.status');
  assert.deepEqual([status.provider.name, status.account.mode, status.account.state], ['codex', 'lease', 'ok']);
  const c = await w.caller('c', p.id);
  const session = await c.create({title: 'Work'});
  const {turn, started} = await c.call('agent.session.send', {session, input: 'run echo hello > out.txt; pwd; pappai me'});
  assert.equal(started, true);
  const end = await until('the result', () => c.events('agent.session.turn.output')[0]);
  assert.match(end.data.model, /^gpt-/);
  assert.deepEqual(end.data, {session, turn, status: 'completed', output: 'ran', model: end.data.model});
  assert.equal(readFileSync(join(c.project, 'out.txt'), 'utf8'), 'hello\n');
  assert.ok(w.printed().includes(c.project) && w.printed().includes(session) && w.printed().includes(c.lease), w.printed());
  const {items, turns} = await c.call('agent.session.history', {session});
  assert.deepEqual(items.map(i => [i.kind, i.role ?? i.name, i.text]), [['message', 'user', 'run echo hello > out.txt; pwd; pappai me'], ['tool', 'exec_command', undefined], ['message', 'assistant', 'ran']]);
  assert.equal(turns[turn].status, 'completed');
  assert.equal((await c.call('agent.session.turn.get', {session, turn})).output, 'ran');
  assert.equal((await c.call('agent.session.list')).sessions[0].title, 'Work');
  // A session is for whoever gave its lease: not for the main APP either.
  assert.equal((await w.owner.call(main, 'agent.session.get', {session})).error.code, 'agent.session_not_found');
  await c.call('agent.session.delete', {session});
  assert.equal((await c.raw('agent.session.get', {session})).error.code, 'agent.session_not_found');
  await until('the news', () => c.events('agent.sessions.changed').some(e => e.data.change === 'deleted'));
});

test('the agent sees the folder of its lease and nothing of the APP', async t => {
  const w = await world(t), main = await w.main(), p = await w.profile('p', main), c = await w.caller('c', p.id), secret = join(w.dir, 'main', '.pappai-codex', main, 'codex', 'config.toml');
  // Links that lead to the files of the main APP: they must open nothing.
  symlinkSync(secret, join(c.project, 'AGENTS.md'));
  mkdirSync(join(c.project, '.agents/skills/x'), {recursive: true}); symlinkSync(secret, join(c.project, '.agents/skills/x/SKILL.md'));
  mkdirSync(join(c.project, '.claude/skills/y'), {recursive: true}); symlinkSync(secret, join(c.project, '.claude/skills/y/SKILL.md'));
  mkdirSync(join(c.project, '.claude/skills/z'), {recursive: true}); writeFileSync(join(c.project, '.claude/skills/z/SKILL.md'), '---\nname: z\ndescription: MARK_Z\n---\n');
  writeFileSync(join(c.project, 'CLAUDE.md'), 'MARK_CLAUDE');
  const session = await c.create();
  await c.run(session, `run cat ${secret}; ls -a ${w.dir}/main /workspace; ls /run/codex; env; cat /proc/net/dev; ls /run/pappai`);
  const out = w.printed();
  assert.ok(!out.includes('model_provider') && out.includes('codex'), out);
  assert.ok(!/main\\n|pkgs/.test(out), out);
  assert.ok(!/CODEX_HOME|CODEX_EXEC|PAPPAI_APP/.test(out), out);
  assert.ok(!/eth0/.test(out), out);
  const all = JSON.stringify(w.provider.requests);
  assert.ok(all.includes('MARK_Z') && !all.includes('model_providers.stub'));
  assert.ok(!existsSync(join(c.project, '.codex')));
});

test('with a network the ports of the main APP answer nobody without the token', async t => {
  const w = await world(t), main = await w.main(), c = await w.caller('c', main, {network: true});
  const session = await c.create();
  await c.run(session, 'run echo ready');
  const listening = () => readFileSync('/proc/net/tcp', 'utf8').split('\n').slice(1).map(l => l.trim().split(/\s+/)).filter(f => f[3] === '0A' && f[1].startsWith('0100007F')).map(f => parseInt(f[1].split(':')[1], 16));
  const ports = listening().filter(p => !w.provider.url.includes(`:${p}/`));
  assert.ok(ports.length >= 2, `${ports}`);
  await c.run(session, `run for p in ${ports.join(' ')}; do echo "$p $(wget -S -O - --post-data '{}' http://127.0.0.1:$p/ 2>&1 | grep -o 'HTTP/1.1 [0-9]*' | head -1)"; done`);
  const answers = w.printed();
  for (const port of ports) assert.match(answers, new RegExp(`${port} HTTP/1.1 (401|404)`), answers);
});

test('a profile neither reads the sessions of another one nor hears of them', async t => {
  const w = await world(t), main = await w.main(), [a, b] = [await w.profile('a', main), await w.profile('b', main)], ca = await w.caller('ca', a.id), cb = await w.caller('cb', b.id);
  const session = await ca.create();
  await ca.run(session, 'hello');
  await until('events of a', () => ca.events('agent.session.turn.output').length);
  for (const [method, input] of [['get'], ['history'], ['send', {input: 'x'}], ['delete'], ['interrupt'], ['fork']]) assert.equal((await cb.raw(`agent.session.${method}`, {session, ...input})).error?.code, 'agent.session_not_found', method);
  assert.deepEqual(await cb.call('agent.session.list'), {sessions: []});
  await sleep(300);
  assert.deepEqual(cb.events().filter(e => e.name !== 'agent.status.changed'), []);
  // The lease of one caller is nothing to another one.
  assert.equal((await cb.raw('agent.session.create', {lease: ca.lease})).error.code, 'permission_denied');
});

test('closing the lease in a turn ends the turn and deletes the session', async t => {
  const w = await world(t), main = await w.main(), p = await w.profile('p', main), c = await w.caller('c', p.id);
  const session = await c.create();
  await c.call('agent.session.send', {session, input: 'run touch started; sleep 60; touch late'});
  await until('the command', () => existsSync(join(c.project, 'started')));
  await w.own(c.lease, '$.node.delete');
  await until('the end', () => c.events('agent.session.turn').some(e => e.data.state === 'ended'));
  await until('the deletion', () => c.events('agent.sessions.changed').some(e => e.data.change === 'deleted'));
  assert.deepEqual((await w.own(main, 'agent.session.list')).sessions, []);
  assert.ok(!existsSync(join(c.project, 'late')));
});

test('a suspended lease stops the work and keeps the session', async t => {
  const w = await world(t), main = await w.main(), c = await w.caller('c', main);
  const session = await c.create();
  await c.run(session, 'one');
  await w.own(c.lease, '$.lifecycle.stop');
  assert.equal((await c.raw('agent.session.send', {session, input: 'x'})).error.code, 'lease_suspended');
  assert.equal((await c.call('agent.session.history', {session})).items.length, 2);
  await w.own(c.lease, '$.lifecycle.start');
  assert.equal((await c.run(session, 'run echo again')).output, 'ran');
});

test('sessions outlive a restart of the APP; those of a lease that went meanwhile do not', async t => {
  const w = await world(t), main = await w.main(), p = await w.profile('p', main), c = await w.caller('c', p.id), d = await w.caller('d', p.id);
  const [kept, gone] = [await c.create(), await d.create()];
  await c.run(kept, 'one');
  const {turn} = await c.call('agent.session.send', {session: kept, input: 'run touch started; sleep 60'});
  await until('the command', () => existsSync(join(c.project, 'started')));
  await w.own(main, '$.lifecycle.stop');
  assert.equal((await w.own(p.id, 'agent.status')).account.state, 'main_unreachable');
  assert.equal((await c.raw('agent.session.list')).error.code, 'account_unavailable');
  await w.own(d.lease, '$.node.delete');
  await w.own(main, '$.lifecycle.start');
  await until('the account', async () => (await w.own(p.id, 'agent.status')).account.state === 'ok');
  const cut = await c.call('agent.session.turn.get', {session: kept, turn});
  assert.deepEqual([cut.state, cut.status], ['ended', 'failed']);
  assert.equal((await c.run(kept, 'run echo again')).output, 'ran');
  await until('the sweep', async () => !(await w.own(main, 'agent.session.list')).sessions.some(s => s.session === gone));
  await until('events again', () => c.events('agent.session.turn.output').some(e => e.data.output === 'ran'));
});

test('the MCP connections of a profile work without a permission of the caller', async t => {
  const w = await world(t), main = await w.main();
  const mcp = await w.app({handlers: {use: {run: {command: '/usr/local/bin/node', args: [`${PKGS}/tests/fake-mcp.mjs`, 'Tracker']}, timeoutMs: null}},
    features: {'mcp.use': {type: 'method', handler: 'use', description: 'x', streams: {stdin: 'required', stdout: 'required'}, timeoutMs: null, schema: {input: {type: 'object', properties: {tools: {type: 'object'}}}}}}},
    {permissions: [], files: {open: [], keys: {code: {origin: '~', key: 'workspace', path: '/pkgs', access: 'R'}}}});
  const p = await w.profile('p', main, {permissions: [{node: mcp, methods: 'mcp.use'}], mcp: [{node: mcp, tools: {readOnly: true}}]});
  assert.deepEqual(p.warnings, []);
  const c = await w.caller('c', p.id);
  const session = await c.create({strict: true});
  await c.run(session, 'tool mcp__tracker');
  assert.match(w.printed(), /Tracker 1/);
  const denied = await w.profile('q', main, {mcp: [{node: mcp}]}), d = await w.caller('d', denied.id);
  assert.deepEqual(denied.warnings.map(x => [x.field, x.code]), [['/mcp/0', 'permission_denied']]);
  const made = await d.call('agent.session.create', {lease: d.lease});
  assert.deepEqual(made.mcp.map(m => [m.ok, m.error.code]), [[false, 'pappai.permission_denied']]);
  assert.equal((await d.raw('agent.session.create', {lease: d.lease, strict: true})).error.code, 'mcp_unavailable');
});

test('one task, with a lease and without', async t => {
  const w = await world(t), main = await w.main(), p = await w.profile('p', main), c = await w.caller('c', p.id);
  assert.deepEqual(await c.call('agent.execute', {input: 'q'}), {output: 're:q'});
  // Codex lists its tools all the same; without a lease there is nowhere to run them.
  await c.call('agent.execute', {input: 'run id'});
  assert.ok(!w.printed().includes('uid='), w.printed());
  assert.deepEqual(await c.call('agent.execute', {input: 'run pwd > where.txt', lease: c.lease, settings: {cwd: c.project}}), {output: 'ran'});
  assert.equal(readFileSync(join(c.project, 'where.txt'), 'utf8').trim(), c.project);
  assert.deepEqual((await w.own(main, 'agent.session.list')).sessions, []);
});

test('a lease that goes stops one task too, and one without processes is refused', async t => {
  const w = await world(t), main = await w.main(), p = await w.profile('p', main), c = await w.caller('c', p.id), d = await w.caller('d', p.id, {lease: {exec: false}});
  const task = c.raw('agent.execute', {input: 'run touch started; sleep 60', lease: c.lease, settings: {cwd: c.project}});
  await until('the command', () => existsSync(join(c.project, 'started')));
  await w.own(c.lease, '$.node.delete');
  assert.equal((await task).error?.code, 'lease_revoked');
  const session = await d.create();
  assert.equal((await d.raw('agent.session.run', {session, input: 'run id'})).error?.code, 'agent.environment_failed');
});

test('a switch of the account answers the callers of a profile', async t => {
  const w = await world(t), main = await w.main(), p = await w.profile('p', main), c = await w.caller('c', p.id);
  const session = await c.create(), run = c.raw('agent.session.run', {session, input: 'run touch started; sleep 60'});
  await until('the command', () => existsSync(join(c.project, 'started')));
  await w.own(main, 'agent.config.set', {config: {account: {lease: p.lease}}});
  assert.deepEqual([(await run).result?.status, (await run).result?.error], ['failed', 'the app restarted']);
  await until('the end', () => c.events('agent.session.turn').some(e => e.data.state === 'ended'));
});

test('an agent of the main APP cannot name the lease of somebody else', async t => {
  const w = await world(t), main = await w.main(), victim = await w.caller('victim', main);
  const rights = [{node: main, methods: ['account.**', 'agent.**']}];
  const c = await w.caller('c', main, {rights, lease: {rpc: rights}});
  const session = await c.create();
  await c.run(session, `run pappai call ${main} account.session.create '{"userLease": "${victim.lease}"}' 2>&1`);
  assert.match(w.printed(), /permission_denied/);
  assert.ok(!/session\\*":/.test(w.printed()), w.printed());
});

test('two accounts: a switch waits for a turn, and the sessions go on with the other one', async t => {
  const w = await world(t), main = await w.main(), c = await w.caller('c', main), session = await c.create(), home = join(w.dir, 'main', '.pappai-codex', main);
  const accounts = (method, input) => w.own(main, `codex.accounts.${method}`, input);
  const signIn = (folder, key) => { mkdirSync(folder, {recursive: true}); writeFileSync(join(folder, 'auth.json'), JSON.stringify({auth_mode: 'apikey', OPENAI_API_KEY: key}), {mode: 0o600}); };
  await w.own(main, '$.lifecycle.stop');
  appendFileSync(join(home, 'codex', 'config.toml'), 'requires_openai_auth = true\n');
  signIn(join(home, 'codex'), 'key-a'); signIn(join(home, 'logins', 'a1', 'codex'), 'key-b');
  writeFileSync(join(home, 'accounts.json'), JSON.stringify({selected: 'main', accounts: {main: {}, a1: {state: 'ok', label: 'b@example.org'}}}));
  await w.own(main, '$.lifecycle.start');
  await until('the APP', async () => !(await w.owner.call(main, 'codex.accounts.list')).error);
  await c.call('agent.session.send', {session, input: 'run sleep 3; echo QUINCE'});
  await until('the model', () => w.provider.auth === 'Bearer key-a');
  assert.deepEqual(await accounts('select', {account: 'b@example.org'}), {state: 'waiting', turns: 1});
  assert.deepEqual([(await accounts('list')).switching, (await w.own(main, 'agent.status')).account.switching], [{account: 'a1', turns: 1}, {turns: 1}]);
  assert.equal((await c.call('agent.execute', {input: 'after'})).output, 're:after');
  assert.equal(w.provider.auth, 'Bearer key-b');
  assert.equal(c.events('agent.session.turn.output')[0].data.status, 'completed');
  assert.equal((await c.run(session, 'and now')).output, 're:and now');
  assert.match(JSON.stringify(w.provider.requests.at(-1)), /QUINCE/);
  await accounts('logout', {account: 'main'});
  assert.deepEqual((await accounts('list')).accounts.map(a => [a.account, a.selected]), [['a1', true]]);
  assert.ok(!existsSync(join(home, 'logins', 'main')));
});

const KEYS = ['abc.DEF/first-0001', 'abc.DEF/second-0002'], MODELS = {data: [{id: 'gpt-own', context_window: 1000000, effort: {supported_levels: ['low', 'high'], default_level: 'high'}}, {id: 'gpt-other', context_window: 200000}]};
test('another provider: a key signs in, an agent works with it and cannot find it', async t => {
  const w = await world(t, {keys: KEYS, models: MODELS}), main = await w.keyed(KEYS[0], 'gpt-own'), c = await w.caller('c', main), session = await c.create(), home = join(w.dir, 'main');
  // The search does not find itself, and a planted file shows that it finds anything at all.
  const look = `echo made > out.txt; printf 'abc.%s' DEF > planted; echo "seen $({ env; cat /proc/[0-9]*/environ /proc/[0-9]*/cmdline; } 2>/dev/null | tr '\\0' '\\n' | grep -c 'abc.DE[F]')"; find . ${home} /tmp /run /etc -type f -size -9000k -exec grep -ls 'abc.DE[F]' {} + 2>/dev/null | sed 's/^/FOUND /'; echo looked`;
  const done = await c.run(session, `run ${look}`);
  assert.deepEqual([done.output, done.model, w.provider.auth], ['ran', 'gpt-own', `Bearer ${KEYS[0]}`]);
  assert.equal(readFileSync(join(c.project, 'out.txt'), 'utf8'), 'made\n');
  assert.ok(w.printed().includes('seen 0') && w.printed().includes('looked') && !w.printed().includes('abc.DEF'), w.printed());
  assert.deepEqual(w.printed().match(/FOUND [^\\]+/g), ['FOUND ./planted']);
  const {account} = await w.own(main, 'codex.accounts.login', {key: KEYS[1], model: 'gpt-other', label: 'two'});
  await w.own(main, 'codex.accounts.select', {account});
  assert.deepEqual([(await c.run(session, 'more')).model, w.provider.auth], ['gpt-other', `Bearer ${KEYS[1]}`]);
  assert.match(JSON.stringify(w.provider.requests.at(-1)), /looked/);
  await w.own(main, '$.lifecycle.stop'); await w.own(main, '$.lifecycle.start');
  await until('the APP', async () => !(await w.owner.call(main, 'codex.accounts.list')).error);
  assert.equal((await c.run(session, 'again')).output, 're:again');
  const told = JSON.stringify([await w.own(main, 'agent.status'), await w.own(main, 'agent.config.get'), await w.own(main, 'codex.accounts.list'), await c.call('agent.session.get', {session}), c.events()]);
  assert.ok(told.includes('…0002') && !told.includes('abc.DEF'), told);
  assert.equal((await w.owner.call(main, 'agent.config.set', {config: {account: 'self'}})).error.code, 'provider_in_use');
});

test('a profile works with the provider of the main APP and has no images', async t => {
  const w = await world(t, {keys: KEYS, models: MODELS}), main = await w.keyed(KEYS[0], 'gpt-own'), p = await w.profile('p', main), c = await w.caller('c', p.id);
  assert.equal((await c.run(await c.create(), 'hello')).model, 'gpt-own');
  const status = await w.own(p.id, 'agent.status');
  assert.deepEqual([status.account.service, status.imagegen, (await w.own(p.id, 'agent.models')).models.map(m => m.id)], ['Stand-in', false, ['gpt-own', 'gpt-other']]);
  assert.equal((await c.raw('codex.imagegen', {prompt: 'x', out: join(c.project, 'x.png')})).error.code, 'permission_denied');
});
