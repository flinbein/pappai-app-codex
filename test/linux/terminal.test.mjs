// The real terminal program of Codex on a real terminal, in the sandbox of a lease.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { crc32, deflateSync } from 'node:zlib';
import { PKGS, sleep, test, until, world } from './codex-world.ts';
// @ts-ignore: comes with the image
const { default: xterm } = await import(`${PKGS}/node_modules/@xterm/headless/lib-headless/xterm-headless.js`);

function png() {
  const chunk = (type, data) => { const b = Buffer.concat([Buffer.from(type), data]), l = Buffer.alloc(4), c = Buffer.alloc(4); l.writeUInt32BE(data.length); c.writeUInt32BE(crc32(b)); return Buffer.concat([l, b, c]); };
  const head = Buffer.alloc(13); head.writeUInt32BE(64, 0); head.writeUInt32BE(64, 4); head[8] = 8; head[9] = 2;
  const rows = Buffer.concat(Array(64).fill(Buffer.from([0, ...Array(64).fill([255, 0, 0]).flat()])));
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', head), chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0))]);
}

const ALL = {files: true, rpc: true, exec: true, delegate: 1};
/** codex.terminal of an APP, as somebody. lend: a lease for the call. sixel: the terminal shows images. */
function terminal(t, c, app, {lend, sixel = false} = {}) {
  const term = new xterm.Terminal({rows: 40, cols: 110, allowProposedApi: true});
  const child = spawn('python3', [`${PKGS}/tests/terminal.py`, '40', '110', 'pappai', '--as', c.id, 'call', app, 'codex.terminal', ...(lend ? ['--lease', JSON.stringify(lend)] : []), '--tty'], {stdio: ['pipe', 'pipe', 'inherit']});
  t.after(() => child.kill('SIGKILL'));
  const w = {raw: '', code: undefined, type: s => child.stdin.write(s), kill: () => child.kill('SIGKILL')};
  child.on('close', code => { w.code = code; });
  child.stdout.on('data', d => { w.raw += d.toString('latin1'); term.write(d); });
  term.onData(d => child.stdin.write(sixel ? d.replace('\x1b[?1;2c', '\x1b[?62;4;9;22c') : d));
  w.screen = () => Array.from({length: term.rows}, (_, i) => term.buffer.active.getLine(term.buffer.active.viewportY + i)?.translateToString(true) ?? '').join('\n').replace(/(\n\s*){2,}/g, '\n');
  w.see = async (what, ms = 20_000) => { try { return await until(`${what}`, () => { const s = w.screen(); return (typeof what === 'string' ? s.includes(what) : what.test(s)) && s; }, ms); } catch (e) { throw new Error(`${e.message} (code ${w.code})\n${w.screen()}`); } };
  // The program takes a line that comes at once with its Enter for a pasted one.
  w.send = async text => { w.type(text); await sleep(250); w.type('\r'); };
  w.ready = () => w.see(/gpt-\S+.*\//i);
  const row = i => term.buffer.active.getLine(term.buffer.active.viewportY + i)?.translateToString(true) ?? '';
  /** Clicks on a text of the form, the last one with it; down: so many lines below. */
  w.click = async (text, {down = 0, right = 0} = {}) => {
    await w.see(text);
    // Something else may still be moving it.
    await sleep(150);
    const y = Array.from({length: term.rows}, (_, i) => i).findLast(i => row(i).includes(text)), at = `${row(y).lastIndexOf(text) + 2 + right};${y + down + 1}`;
    w.type(`\x1b[<0;${at}M`); w.type(`\x1b[<0;${at}m`);
    await sleep(150);
  };
  /** Goes to a page: its name stands first in the navigation. */
  w.page = async name => {
    await sleep(150);
    const y = Array.from({length: term.rows}, (_, i) => i).find(i => row(i).slice(0, 26).includes(name)), at = `${row(y).indexOf(name) + 2};${y + 1}`;
    w.type(`\x1b[<0;${at}M`); w.type(`\x1b[<0;${at}m`);
    await sleep(150);
  };
  /** From the empty list, or the page of a new session, to the program. */
  w.start = async (cwd, {instructions} = {}) => {
    await w.see(/no sessions yet|Search/);
    await w.page('New session');
    // The folder is found with a process of the lease.
    await w.see(/Folder[\s\S]*│ \//);
    await w.click('Folder', {down: 2});
    w.type('\x05\x15'); await sleep(100); w.type(cwd); await w.see(cwd);
    w.type('\t\t'); await sleep(100); if (instructions) w.type(instructions);
    w.type('\t'); await sleep(100); w.type('\r');
    return w.ready();
  };
  /** Opens a session of the list; without a title the one that is chosen already. */
  w.choose = async title => {
    if (title) {
      await w.see('Search'); await w.see(title);
      if (title !== 'Untitled') { w.type('\x1b[Z'); await sleep(100); w.type(title); await sleep(600); w.type('\t'); await sleep(100); }
      w.type('\r');
      await w.see('Delete');
      await sleep(400);
    }
    w.type('\r');
  };
  w.quit = async () => { await w.send('/quit'); return w.see('Search'); };
  w.end = () => until('the end', () => w.code !== undefined);
  return w;
}

const sleeping = seconds => readdirSync('/proc').some(p => { try { return /^\d+$/.test(p) && readFileSync(`/proc/${p}/cmdline`, 'utf8') === `sleep\0${seconds}\0`; } catch { return false; } });

for (const kind of ['the main APP', 'a profile']) test(`with a lent lease the terminal of ${kind} makes a session that opens again only with one`, async t => {
  const w = await world(t), main = await w.main(), app = kind === 'a profile' ? (await w.profile('p', main)).id : main;
  const c = await w.caller('c', app), began = Date.now(), x = terminal(t, c, app, {lend: ALL});
  await x.see('no sessions yet');
  const form = Date.now() - began;
  await x.start(c.project);
  await x.send('run echo from-terminal > out.txt; id -u; env; ls -la /tmp /run');
  await x.see('ran');
  assert.equal(readFileSync(join(c.project, 'out.txt'), 'utf8'), 'from-terminal\n');
  assert.deepEqual((await c.call('agent.session.list')).sessions, []);
  assert.deepEqual(c.events('agent.session.turn.output'), []);
  const list = await x.quit();
  assert.match(list, /no lease of its own/); assert.ok(list.includes(c.project), list);
  const chosen = Date.now();
  await x.choose();
  await x.ready();
  await x.see('from-terminal');
  const program = Date.now() - chosen;
  console.log(`# the form of ${kind}: ${form} ms, the program: ${program} ms`);
  assert.ok(form < 4000 && program < 4000, `${form} ${program}`);
  await x.send('second'); await x.see('re:second');
  await x.quit();
  x.type('\x03');
  await x.end();
  assert.equal(x.code, 0, x.screen());

  // Another call lends another lease.
  const again = terminal(t, c, app, {lend: ALL});
  await again.choose('from-terminal');
  await again.ready();
  await again.see('re:second');
  await again.send('run pwd > where.txt'); await until('the file', () => existsSync(join(c.project, 'where.txt')));
  assert.equal(readFileSync(join(c.project, 'where.txt'), 'utf8').trim(), c.project);
  // Its processes end with the call, and so does the turn.
  await again.send('run sleep 986.5');
  await until('the process', () => sleeping('986.5'));
  again.kill();
  await until('the end of the process', () => !sleeping('986.5'));

  const none = terminal(t, c, app);
  await none.see('from-terminal');
  none.type('\r');
  await none.see('no lease of its own. To');
  assert.ok(!none.screen().includes('Open'));
});

for (const kind of ['the main APP', 'a profile']) test(`without a lent lease the terminal of ${kind} makes a session on a lasting one`, async t => {
  const w = await world(t), main = await w.main(), app = kind === 'a profile' ? (await w.profile('p', main)).id : main;
  const c = await w.caller('c', app), x = terminal(t, c, app);
  await x.start(c.project, {instructions: 'KEEP-TO-THIS'});
  await x.send('one'); await x.see('re:one');
  assert.ok(JSON.stringify(w.provider.requests.at(-1)).includes('KEEP-TO-THIS'));
  const [{session}, ...more] = (await c.call('agent.session.list')).sessions;
  assert.deepEqual(more, []);
  await until('the event', () => c.events('agent.session.turn.output').some(e => e.data.session === session));
  assert.match(await x.quit(), /lease “session” of c/);
  // The session goes on without its window, and opens again with whatever is lent.
  await c.run(session, 'second');
  const d = await w.caller('d', app), y = terminal(t, d, app, {lend: ALL});
  await y.choose('one');
  await y.see('re:second');
  await y.send('run echo x > by-d.txt');
  await until('the file', () => existsSync(join(c.project, 'by-d.txt')));
  assert.ok(!existsSync(join(d.project, 'by-d.txt')));
  assert.deepEqual((await d.call('agent.session.list')).sessions, []);
});

test('a connection that is missing is named before the program, and a main APP that stops ends the program', async t => {
  const w = await world(t), main = await w.main(), p = await w.profile('p', main, {mcp: [{node: main}]}), c = await w.caller('c', p.id), x = terminal(t, c, p.id);
  const program = x.start(c.project);
  program.catch(() => {});
  await x.see('is not available');
  x.type('\r');
  await program;
  await w.own(main, '$.lifecycle.stop');
  await x.see('Press Enter to return to the sessions');
  x.type('\r');
  await x.see('cannot be used now');
  await w.own(p.id, '$.lifecycle.stop');
  await x.end();
  assert.notEqual(x.code, 0);
});

test('a terminal that cannot work says why', async t => {
  const w = await world(t), main = await w.main(), p = await w.profile('p', main), d = await w.caller('d', p.id, {lease: {delegate: 0}}), x = terminal(t, d, p.id);
  await x.see('no sessions yet'); x.type('\r');
  await x.see('Choose a lease'); x.type('\r');
  await x.see(/does not allow this APP to pass it on/);
  await w.own(main, '$.lifecycle.stop');
  const y = terminal(t, d, p.id);
  await y.see('stopped or does not answer');
});

test('images are drawn where the terminal shows them', async t => {
  const w = await world(t, {answer: (_, last) => last.includes('_output') ? {text: 'seen'} : {call: {name: 'view_image', args: {path: `${JSON.parse(last).content.at(-1).text}/a.png`}}}}), main = await w.main();
  for (const sixel of [true, false]) {
    const c = await w.caller(`c${sixel}`, main);
    writeFileSync(join(c.project, 'a.png'), png());
    const x = terminal(t, c, main, {lend: ALL, sixel});
    await x.start(c.project);
    await x.send(c.project);
    await x.see('seen');
    x.type('\x14');
    if (sixel) await until('the image', () => /\x1bP[0-9;]*q/.test(x.raw)); else await sleep(1500);
    assert.equal(/\x1bP[0-9;]*q/.test(x.raw), sixel);
  }
});

test('@ finds the files of the lease, ! and /model stay in the session', async t => {
  const w = await world(t), main = await w.main(), c = await w.caller('c', main), config = join(w.dir, 'main', '.pappai-codex', main, 'codex', 'config.toml'), before = readFileSync(config, 'utf8');
  mkdirSync(join(c.project, 'deep')); writeFileSync(join(c.project, 'deep', 'needle-file.txt'), 'x');
  const x = terminal(t, c, main);
  await x.start(c.project);
  x.type('@needle');
  await x.see('needle-file.txt');
  x.type('\t'); await sleep(200);
  await x.send(' look');
  await x.see(/re:.*needle-file/);
  await x.send('!id');
  await x.see('Commands with ! do not run here');
  await x.send('hello again');
  await x.see('re:hello again');
  await x.send('/model');
  await x.see(/Select Model/);
  x.type('\x1b[B'); await sleep(200); x.type('\r'); await sleep(500); x.type('\r'); 
  const [{session}] = (await c.call('agent.session.list')).sessions;
  await until('the setting', async () => { const {settings} = await c.call('agent.session.get', {session}); return settings.model && settings.model !== 'gpt-5.4'; }, 5000).catch(e => { throw new Error(`${e.message}\n${x.screen()}`); });
  assert.equal(readFileSync(config, 'utf8'), before);
  // A model that Codex hides, from the list and by its name, and back.
  const model = async () => (await c.call('agent.session.get', {session})).settings.model, becomes = (name, what) => until(what, async () => await model() === name, 5000).catch(e => { throw new Error(`${e.message}: ${name}\n${x.screen()}`); });
  await x.send('/model gpt-5.5'); await becomes('gpt-5.5', 'by name');
  await x.send('/model');
  await x.see(/Select Model/);
  x.type('\x1b[B'); await x.see(/›.*Hidden by Codex/); x.type('\r'); await sleep(500); x.type('\r');
  await becomes('codex-auto-review', 'from the list');
  await x.send('with the hidden one'); await x.see('re:with the hidden one');
  await x.send('/model gpt-5.5'); await becomes('gpt-5.5', 'back');
  await x.send('/model auto-review'); await becomes('codex-auto-review', 'a hidden one by name');
});

test('/new, /fork and /resume go to other sessions of the same lease', async t => {
  const w = await world(t), main = await w.main(), c = await w.caller('c', main), d = await w.caller('d', main);
  await d.run(await d.create({title: 'FOREIGN'}), 'foreign talk');
  const x = terminal(t, c, main);
  const list = async () => (await c.call('agent.session.list')).sessions.filter(s => s.title !== 'FOREIGN');
  await x.start(c.project);
  await x.send('one'); await x.see('re:one');
  const [first] = await list();
  await x.send('/new'); await until('a session', async () => (await list()).length === 2); await sleep(1000);
  await x.send('two'); await x.see('re:two');
  await x.send('/fork'); await until('a copy', async () => (await list()).length === 3); await sleep(1000);
  await x.send('three'); await x.see('re:three');
  await x.send('/resume');
  const picker = await x.see(/one/);
  assert.ok(!picker.includes('oreign'), picker);
  x.type('one'); await sleep(700); x.type('\r');
  await x.see('re:one'); await sleep(700);
  await x.send('four'); await x.see('re:four');
  const {items} = await c.call('agent.session.history', {session: first.session});
  assert.deepEqual(items.filter(i => i.role === 'user').map(i => i.text), ['one', 'four']);
});

test('the lease sees nothing of the main APP or of the window, and the window leaves nothing', async t => {
  const w = await world(t), main = await w.main(), c = await w.caller('c', main), tmp = join(w.ctx.config.paths.tmp, main);
  const x = terminal(t, c, main);
  await x.start(c.project);
  const [{session}] = (await c.call('agent.session.list')).sessions;
  assert.equal(readdirSync(join(tmp, 'codex-windows')).length, 1);
  await c.run(session, `run ls -laR /tmp /run; find / -name 'auth.jso[n]' -o -name 'app-server-contro[l]*' -o -name 'sessions.sqlit[e]' 2>/dev/null; for p in /proc/[0-9]*; do tr '\\0' ' ' < $p/cmdline; done`);
  const out = w.printed();
  assert.ok(!/auth\.json|sessions\.sqlite|app-server-control|[0-9a-f]{64}/.test(out), out);
  // Two windows at once, on one lease.
  const y = terminal(t, c, main);
  await y.choose('run ls'); await y.ready();
  await y.send('both'); await x.see('re:both');
  await c.run(session, 'from a method'); await x.see('re:from a method'); await y.see('re:from a method');
  // A turn goes on without the window that began it.
  await y.send('run sleep 2; echo late > late.txt');
  await until('the turn', async () => !!(await c.call('agent.session.get', {session})).turn);
  y.kill(); await y.end();
  await until('the file', () => existsSync(join(c.project, 'late.txt')));
  await until('one window', () => readdirSync(join(tmp, 'codex-windows')).length === 1);
  // Closing the lease ends the windows.
  await w.own(c.lease, '$.node.delete');
  await x.see('Press Enter to return to the sessions');
  x.type('\r');
  await x.see('no sessions yet');
  await until('nothing left', () => readdirSync(join(tmp, 'codex-windows')).length === 0);
});

test('a window ends with the account of its APP, and nothing in it keeps the APP from starting', async t => {
  const w = await world(t), main = await w.main(), c = await w.caller('c', main), windows = join(w.ctx.config.paths.tmp, main, 'codex-windows');
  const spoil = () => { const home = join(windows, readdirSync(windows).at(-1), 'home', 'x'); mkdirSync(home); writeFileSync(join(home, 'f'), '1'); chmodSync(home, 0); };
  const x = terminal(t, c, main);
  await x.start(c.project);
  spoil();
  await w.own(main, 'agent.config.set', {config: {account: {lease: '00000000-0000-4000-8000-000000000000'}}});
  await x.see('cannot be used now');
  await until('an empty folder', () => readdirSync(windows).length === 0);
  // What an APP that died has left.
  mkdirSync(join(windows, 'wOLD', 'home'), {recursive: true});
  spoil();
  await w.own(main, 'agent.config.set', {config: {account: 'self'}});
  assert.equal((await c.call('agent.session.list')).sessions.length, 1);
  await until('an empty folder', () => readdirSync(windows).length === 0);
  const [{session}] = (await c.call('agent.session.list')).sessions, y = terminal(t, c, main);
  await y.choose('Untitled'); await y.ready();
});

test('an account is shared and chosen in the terminal, and the settings of the profile count', async t => {
  const w = await world(t), main = await w.main(), p = await w.codex('helper', {permissions: [{node: main, lease: true}]}), rights = [{node: true, discover: true}];
  const a = await w.caller('a', main, {rights}), c = await w.caller('c', p, {rights}), x = terminal(t, a, main, {lend: ALL});
  await x.see('no sessions yet');
  await x.page('Account');
  await x.click('Share with an APP');
  await x.see('Share the account with');
  x.type('helper'); await sleep(200); x.type('\r');
  await x.see('◆ helper'); await x.see('Shared.');

  // The profile has nothing yet and begins with its account.
  const y = terminal(t, c, p, {lend: ALL});
  await y.see('Codex needs an account');
  await y.click('Show the accounts');
  await y.click('Signed in');
  await y.see('Signed in with the account of another APP');
  const {config} = await w.own(p, 'agent.config.get');
  assert.equal((await w.own(p, 'agent.status')).account.state, 'ok');
  assert.ok(config.account.lease && !config.limits);
  await y.page('Settings');
  await y.see(/Model[\s\S]*Default \(/);
  await y.click('Instructions', {down: 2}); y.type('KEEP-TO-THAT'); await sleep(100); y.type('\x13');
  await y.see('Saved.');
  assert.equal((await w.own(p, 'agent.config.get')).config.defaults.instructions, 'KEEP-TO-THAT');

  // The folder is chosen in the tree of what the caller lends.
  mkdirSync(join(c.project, 'chosen'));
  await y.page('New session');
  await y.see(/Folder[\s\S]*│ \//);
  await y.click('Folder', {down: 2}); y.type('\x05\x15'); await sleep(100); y.type(join(c.project, 'x')); await y.see(join(c.project, 'x'));
  await y.click('…');
  await y.click('▸ chosen', {right: 2});
  await y.see(join(c.project, 'chosen'));
  await y.click('Start');
  await y.ready();
  await y.send('hello'); await y.see('re:hello');
  assert.ok(JSON.stringify(w.provider.requests.at(-1)).includes('KEEP-TO-THAT'));
});

test('the APP that is stopped by its account says so and goes on when it is back', async t => {
  const w = await world(t), main = await w.main(), p = await w.profile('p', main), c = await w.caller('c', p.id);
  await w.own(main, '$.lifecycle.stop');
  const x = terminal(t, c, p.id, {lend: ALL});
  await x.see('stopped or does not answer');
  await w.own(main, '$.lifecycle.start');
  await x.see('Signed in with the account of another APP', 25_000);
});

test('another provider is chosen in the form, and its models are in the program', async t => {
  const KEY = 'abc.DEF/first-0001', w = await world(t, {keys: [KEY], models: {data: [{id: 'gpt-own', context_window: 1000000}, {id: 'gpt-other', context_window: 200000}]}});
  const main = await w.codex('main', {permissions: [{network: true}, {node: '.', events: ['agent.status.changed', 'account.**']}]}), c = await w.caller('c', main), x = terminal(t, c, main, {lend: ALL});
  await x.click('Use another provider');
  await x.see('goes to this provider');
  await x.click('Address', {down: 2}); x.type(w.provider.url);
  await x.click('Type or paste'); x.type(KEY);
  await x.click('Next');
  await x.click('gpt-own');
  await x.click('Save');
  await x.see('Signed in at');
  assert.equal((await w.own(main, 'codex.accounts.list')).accounts[0].model, 'gpt-own');
  await x.page('Sessions');
  await x.start(c.project);
  await x.send('hello'); await x.see('re:hello');
  assert.deepEqual([w.provider.auth, w.provider.requests.at(-1).model], [`Bearer ${KEY}`, 'gpt-own']);
  await x.send('/model');
  assert.match(await x.see(/Select Model/), /gpt-other/);
  x.type('\x1b'); await sleep(200);
  await x.send('/model gpt-other'); await sleep(300);
  await x.send('second'); await x.see('re:second');
  assert.equal(w.provider.requests.at(-1).model, 'gpt-other');
  assert.ok(!x.raw.includes('abc.DEF'));
});

test('a profile leaves its account and signs in at another provider', async t => {
  const KEY = 'abc.DEF/first-0001', w = await world(t, {keys: [KEY], models: {data: [{id: 'gpt-own', context_window: 1000000}]}}), main = await w.keyed(KEY, 'gpt-own');
  const p = await w.profile('p', main, {permissions: [{network: true}, {node: '.', events: ['agent.status.changed', 'account.**']}]}), c = await w.caller('c', p.id), x = terminal(t, c, p.id, {lend: ALL});
  await x.see('no sessions yet'); await x.page('Account');
  await x.see('with the account of another APP');
  await x.click('Disconnect'); await x.see('Stop using the account'); await x.click('Disconnect');
  await x.click('Use another provider');
  await x.click('Address', {down: 2}); x.type(w.provider.url);
  await x.click('Type or paste'); x.type(KEY);
  await x.click('Next'); await x.click('gpt-own'); await x.click('Save'); await x.see('Signed in at');
  const {account} = await w.own(p.id, 'agent.status');
  assert.deepEqual([account.mode, account.state], ['self', 'ok']);
  await x.page('Sessions'); await x.start(c.project);
  await x.send('hello'); await x.see('re:hello');
});

for (const kind of ['the main APP', 'a profile']) test(`a session of another APP is imported in the terminal of ${kind} and goes on there`, async t => {
  const w = await world(t), a = await w.main(), b = await w.main([], 'second'), app = kind === 'a profile' ? (await w.profile('p', b)).id : b;
  const from = await w.caller('from', a), session = await from.create({title: 'Work'});
  await from.run(session, 'run echo pelican');
  const c = await w.caller('c', app, {rights: [{node: a, methods: ['agent.status', 'codex.sessions.**'], discover: true}]}), x = terminal(t, c, app, {lend: ALL});
  await x.see('no sessions yet');
  await x.page('Import');
  await x.see('Choose an APP'); await x.click('Choose an APP'); await x.click('main');
  await x.click('Work');
  const told = await x.see('Stays behind');
  assert.match(told, /Everything goes over/); assert.match(told, /1 message|2 messages/); assert.ok(!told.includes('another provider'), told);
  // From the card over the level to the folder, and on to the button.
  x.type('\t\t'); await sleep(150); x.type('\x05\x15'); await sleep(100); x.type(c.project); await x.see(c.project);
  x.type('\t\t\t'); await sleep(150); x.type('\r');
  const list = await x.see('Imported');
  assert.match(list, /no lease of its own/);
  await x.choose();
  await x.ready(); await x.see('pelican');
  await x.send('run pwd > where.txt'); await until('the file', () => existsSync(join(c.project, 'where.txt')));
  assert.equal(readFileSync(join(c.project, 'where.txt'), 'utf8').trim(), c.project);
  await until('the model', () => JSON.stringify(w.provider.requests.at(-1)).includes('where.txt') && JSON.stringify(w.provider.requests.at(-1)).includes('pelican'));
  await x.quit();
  assert.equal((await from.call('agent.session.get', {session})).title, 'Work');
  // Another window with another lease opens it: the import holds nothing.
  x.type('\x03'); await x.end();
  const y = terminal(t, c, app, {lend: ALL});
  await y.choose('Work'); await y.ready(); await y.see('pelican');
});
