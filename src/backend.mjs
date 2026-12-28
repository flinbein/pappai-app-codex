// The account that this APP holds: Codex, its sign-in and the sessions.
import { join } from 'node:path';
import { MethodError } from '@flinbein/pappai-agent-kit/runtime';
import { leaseFiles } from '@flinbein/pappai-agent-kit/files';
import { SessionIndex, learnLessors, sweepLeases } from '@flinbein/pappai-agent-kit/sessions';
import { Account } from './account.mjs';
import { ExecBridge } from './exec-bridge.mjs';
import { Images } from './images.mjs';
import { McpGateway } from './mcp-gateway.mjs';
import { createProject } from './project.mjs';
import { createReads } from './read.mjs';
import { AppServer } from './server.mjs';
import { Sessions } from './sessions.mjs';
import { clearWindows, openTerminal } from './terminal/launch.mjs';

/** Threads without a session: deleted ones that a fork still needed, and those of an APP that died while it made them. */
async function strays(server, index) {
  const found = [];
  for (let cursor = null; ; ) {
    const page = await server.rpc('thread/list', {limit: 100, modelProviders: [], useStateDbOnly: true, ...(cursor ? {cursor} : {})});
    found.push(...page.data.map(t => t.id).filter(id => !index.get(id)));
    if (!(cursor = page.nextCursor)) return found;
  }
}

/** The backend of createAgent. onStatus: the sign-in began or ended; signedIn: it has just succeeded. */
export async function startBackend({runtime, home, publish, limits, onStatus, log = m => console.error(m)}) {
  const server = new AppServer({home, log});
  // Every call tries again, so what does not start must not stay.
  try { return await start({server, runtime, home, publish, limits, onStatus, log}); } catch (e) { await server.stop(); throw e; }
}

async function start({server, runtime, home, publish, limits, onStatus, log}) {
  const account = new Account(server), index = new SessionIndex(join(home, 'sessions.sqlite')), exec = new ExecBridge(server, {log}), gateway = new McpGateway({log});
  const windows = new Set();
  let stopped = false;
  const readLease = async lease => {
    let data;
    try { data = await runtime.call(lease, '$.lease.get'); } catch (e) {
      if (['pappai.not_found', 'pappai.permission_denied', 'pappai.lease_revoked'].includes(e.code)) throw new MethodError('lease_revoked', 'The lease of the session is closed');
      throw e;
    }
    if (data.suspended) throw new MethodError('lease_suspended', 'The lease of the session is suspended');
  };
  const images = new Images({server, home, slot: () => sessions.slot(), log});
  const draw = async (lease, args, signal) => {
    const files = await leaseFiles(lease);
    try { return await images.drawTo({...args, files, signal}); } finally { files.close(); }
  };
  const sessions = new Sessions({server, index, exec, gateway, limits, publish, readLease, draw, project: createProject(), onExpired: () => account.expired(), log});
  clearWindows(log);
  account.onChange(onStatus);
  await server.ready;
  // The end of a turn is told to the owner of its session.
  await learnLessors(runtime, index);
  sessions.recover();
  void sweepLeases(runtime, index, row => sessions.delete(row)).then(async () => sessions.sweep(await strays(server, index))).catch(e => log(`old sessions were not cleared: ${e.code ?? e.message}`));
  // An APP that only signs in, or works with the account of another one, keeps its old sessions.
  const sweepUnbound = async () => limits().unboundDays === Infinity ? undefined : sessions.sweepUnbound(limits().unboundDays).catch(e => log(`unused sessions were not deleted: ${e.code ?? e.message}`));
  void sweepUnbound();
  const daily = setInterval(sweepUnbound, 24 * 60 * 60_000);
  daily.unref();
  return {
    server, account, index, sessions, images, reads: createReads({server, index, running: s => sessions.running(s)}),
    status: async () => ({...await account.status(), version: server.version}),
    async models() {
      const all = [];
      for (let cursor = null; ;) {
        const {data, nextCursor} = await server.rpc('model/list', {cursor});
        all.push(...data.filter(m => !m.hidden));
        if (!(cursor = nextCursor)) break;
      }
      return all.map(m => ({id: m.model, name: m.displayName, description: m.description, efforts: m.supportedReasoningEfforts.map(e => e.reasoningEffort), defaultEffort: m.defaultReasoningEffort, isDefault: m.isDefault}));
    },
    /** lent, cwd: for an unbound session, the lease of the window and the folder. */
    async openTerminal({row, access, lent, cwd}) {
      if (!row.lease) { await sessions.lend(row.session, lent, {cwd}); row = index.get(row.session); }
      let files;
      try {
        files = await leaseFiles(row.lease ?? lent);
        const {close, ...window} = await openTerminal({row, lent, access, sessions, server, index, readFile: files.read, log});
        const end = async () => { windows.delete(end); try { await close(); } finally { files.close(); } };
        windows.add(end);
        if (stopped) { await end(); throw new MethodError('account_unavailable', 'This APP does not hold its account any more'); }
        return {...window, close: end};
      } catch (e) {
        files?.close();
        // Otherwise it would look open in a window that is not there.
        if (!row.lease) await sessions.takeBack(row.session);
        throw e;
      }
    },
    async stop(options) { stopped = true; clearInterval(daily); await Promise.all([...windows].map(end => end())); await sessions.stop(options); await Promise.all([exec.stop(), gateway.stop(), server.stop()]); index.close(); },
  };
}
