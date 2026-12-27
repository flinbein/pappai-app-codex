// The terminal program of Codex in the sandbox of a lease, with a folder of its own and the socket of its filter.
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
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

/** Windows of an APP that died: its /tmp stays. */
export const clearWindows = () => rmSync(WINDOWS, {recursive: true, force: true});

export function launchTerminal({lease, session, dir, cwd = '/tmp', binary = codexBinary()}) {
  return {command: 'pappai', args: ['--as', lease, '--tag', `session=${session}`, 'run', '--tty',
    '--forward-holder', `${dirname(binary)}:/run/codex:ro`, '--forward-holder', `${dir}/home:${HOME}:rw`, '--forward-holder', `${dir}/daemon:${DAEMON}:ro`,
    '--env', 'TERM={{TERM}}', '--env', `CODEX_HOME=${HOME}`,
    '/bin/sh', '-c', 'cd "$1" && shift && exec "$@"', 'sh', cwd, '/run/codex/codex', '--remote', `unix://${LINK}`, 'resume', session]};
}

/** options: those of openFilter without its places. */
export async function openTerminal({row, ...options}) {
  mkdirSync(WINDOWS, {recursive: true, mode: 0o700});
  const dir = mkdtempSync(join(WINDOWS, 'w'));
  const clear = () => rmSync(dir, {recursive: true, force: true});
  try {
    for (const d of ['home', 'daemon', 'home/app-server-control']) mkdirSync(join(dir, d), {mode: 0o700});
    writeFileSync(join(dir, 'home/config.toml'), CONFIG);
    symlinkSync(`${DAEMON}/${SOCKET}`, join(dir, 'home/app-server-control/app-server-control.sock'));
    const filter = await openFilter({...options, row, home: HOME, socketPath: join(dir, 'daemon', SOCKET)});
    return {...launchTerminal({lease: row.lease, session: row.session, dir, cwd: row.settings.cwd}), close: async () => { await filter.close(); clear(); }};
  } catch (e) { clear(); throw e; }
}
