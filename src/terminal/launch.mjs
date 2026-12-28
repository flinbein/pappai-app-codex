// The terminal program of Codex in the sandbox of a lease, with a folder of its own and the socket of its filter.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { codexBinary } from '../server.mjs';
import { openFilter } from '../tui-filter.mjs';

const WINDOWS = '/tmp/codex-windows';
/** CODEX_HOME in the sandbox. */
export const HOME = '/run/codex-home';
const LINK = `${HOME}/app-server-control/app-server-control.sock`;
// Codex reads files and shows images itself only if it takes the server for its own daemon. It recognises one by this
// link to a socket in a folder that belongs to it; processes in a sandbox have the user ID 0.
const DAEMON = '/tmp/codex-daemon-0', SOCKET = createHash('sha256').update(LINK).digest('hex');
// Nothing runs on the side of the terminal; with another sandbox mode it warns about a sandbox that it cannot make.
const CONFIG = 'sandbox_mode = "danger-full-access"\napproval_policy = "never"\ncheck_for_update_on_startup = false\n[analytics]\nenabled = false\n';

// The sandbox of a lease writes into the folder: it may be large, still in use, or closed even to its owner. chmod and rm
// follow no link out of it.
const REMOVE = 'for i in 1 2 3 4 5; do rm -rf -- "$1" && exit; chmod -R u+rwx -- "$1"; rm -rf -- "$1" && exit; sleep 1; done 2>/dev/null; exit 1';
/** Removes a folder in the background. Never throws: a window must not be able to stop the APP. */
function remove(dir, log) {
  const child = spawn('/bin/sh', ['-c', REMOVE, 'sh', dir], {stdio: 'ignore'});
  child.on('error', e => log(`${dir} was not removed: ${e.code}`));
  child.on('exit', code => { if (code) log(`${dir} was not removed; the next start tries again`); });
}

/** Windows of an APP that died: its /tmp stays. */
export function clearWindows(log) {
  let left = [];
  try { left = readdirSync(WINDOWS); } catch { /* there were none */ }
  for (const name of left) remove(join(WINDOWS, name), log);
}

export function launchTerminal({lease, session, dir, cwd = '/tmp', binary = codexBinary()}) {
  return {command: 'pappai', args: ['--as', lease, '--tag', `session=${session}`, 'run', '--tty',
    '--forward-holder', `${dirname(binary)}:/run/codex:ro`, '--forward-holder', `${dir}/home:${HOME}:rw`, '--forward-holder', `${dir}/daemon:${DAEMON}:ro`,
    '--env', 'TERM={{TERM}}', '--env', `CODEX_HOME=${HOME}`,
    '/bin/sh', '-c', 'cd "$1" && shift && exec "$@"', 'sh', cwd, '/run/codex/codex', '--remote', `unix://${LINK}`, 'resume', session]};
}

/** options: those of openFilter without its places. */
export async function openTerminal({row, lent, ...options}) {
  mkdirSync(WINDOWS, {recursive: true, mode: 0o700});
  const dir = mkdtempSync(join(WINDOWS, 'w'));
  const clear = () => remove(dir, options.log);
  try {
    for (const d of ['home', 'daemon', 'home/app-server-control']) mkdirSync(join(dir, d), {mode: 0o700});
    writeFileSync(join(dir, 'home/config.toml'), CONFIG);
    symlinkSync(`${DAEMON}/${SOCKET}`, join(dir, 'home/app-server-control/app-server-control.sock'));
    const filter = await openFilter({...options, row, lent, home: HOME, socketPath: join(dir, 'daemon', SOCKET)});
    let closing;
    return {...launchTerminal({lease: row.lease ?? lent, session: row.session, dir, cwd: row.settings.cwd}), ended: filter.closed, close: () => closing ??= filter.close().then(clear)};
  } catch (e) { clear(); throw e; }
}
