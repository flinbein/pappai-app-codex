// The account that this APP holds: Codex, its sign-in and the sessions.
import { existsSync, mkdirSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { Accounts, Gate } from '@flinbein/pappai-agent-kit/accounts';
import { MethodError } from '@flinbein/pappai-agent-kit/runtime';
import { leaseFiles } from '@flinbein/pappai-agent-kit/files';
import { SessionIndex, learnLessors, sweepLeases } from '@flinbein/pappai-agent-kit/sessions';
import { Account, KeyAccount } from './account.mjs';
import { ExecBridge } from './exec-bridge.mjs';
import { Images } from './images.mjs';
import { McpGateway } from './mcp-gateway.mjs';
import { listModels } from './models.mjs';
import { createProject } from './project.mjs';
import { Provider, checkKey } from './provider.mjs';
import { createReads } from './read.mjs';
import { AppServer, hide } from './server.mjs';
import { Sessions } from './sessions.mjs';
import { clearWindows, openTerminal } from './terminal/launch.mjs';
import { createTransfer } from './transfer.mjs';

/** Threads without a session: deleted ones that a fork still needed, and those of an APP that died while it made them. */
async function strays(server, index) {
  const found = [];
  for (let cursor = null; ; ) {
    const page = await server.rpc('thread/list', {limit: 100, modelProviders: [], useStateDbOnly: true, ...(cursor ? {cursor} : {})});
    found.push(...page.data.map(t => t.id).filter(id => !index.get(id)));
    if (!(cursor = page.nextCursor)) return found;
  }
}

/** Codex keeps the sign-in beside everything else, so that of the account in use is there and the others are in folders of
 *  their own. The files are only renamed, never read. */
function signIns(home) {
  const root = join(home, 'logins'), used = join(home, 'codex', 'auth.json'), of = id => join(root, id, 'codex', 'auth.json');
  return {root, move(from, to) {
    // It is in place already: the APP ended right after this.
    if (!existsSync(of(to))) return;
    mkdirSync(join(root, from, 'codex'), {recursive: true, mode: 0o700});
    // A new key waits there for its turn, and goes before the one in use.
    const had = existsSync(used) && !existsSync(of(from));
    if (had) renameSync(used, of(from));
    try { renameSync(of(to), used); } catch (e) { if (had) renameSync(of(from), used); throw e; }
  }, has: id => existsSync(of(id)), drop: id => rmSync(of(id), {force: true})};
}

/** The backend of createAgent. onStatus: the sign-in began or ended; signedIn: it has just succeeded. provider: that of the configuration, for another one than OpenAI. */
export async function startBackend({runtime, home, publish, limits, onStatus, provider: config, openai = 'https://api.openai.com/v1', log = m => console.error(m)}) {
  const files = signIns(home), provider = config ? new Provider({config, home, root: files.root, log}) : null, gate = new Gate({turns: () => now.sessions?.turns ?? 0});
  // What needs Codex comes with it. An unfinished switch ends before Codex starts.
  const now = {}, others = new Map();
  const networkAllowed = async () => ![false, 'denied'].includes(await runtime.check({type: 'network'}));
  /** Another account has a Codex of its own while somebody signs in or out there. */
  const other = async id => {
    const server = new AppServer({home: join(files.root, id), log});
    others.set(id, server);
    await server.ready;
    return new Account(server, {networkAllowed});
  };
  const free = async id => { const server = others.get(id); others.delete(id); await server?.stop(); };
  const keys = provider ? {
    signIn: async () => { throw new MethodError('key_required', 'An account of this provider signs in with a key', {path: '/key'}); },
    addKey: (id, key, settings) => provider.add(id, key, settings),
    check: (_, settings) => provider.check(settings),
    logout: async id => { if (id !== accounts.selected) provider.remove(id); else if ((await now.account.status()).state !== 'login_required') await now.account.logout(); },
    async use(_, to) {
      if (!provider.key(to)) throw new MethodError('not_logged_in', 'This account has no key');
      const valid = await provider.prepare(to);
      await now.server.restart(() => provider.use(to));
      now.account.replaced();
      if (!valid) now.account.expired();
    },
  } : {
    async addKey(id, key) {
      const warnings = await checkKey({baseUrl: openai, key});
      hide(key);
      try { await other(id); await others.get(id).rpc('account/login/start', {type: 'apiKey', apiKey: key}); } finally { await free(id); }
      return {warnings};
    },
    // The models of an account that is not in use are not known; without its own a turn takes the default one.
    async check(id, {model}) { if (model && id === accounts.selected && !(await listModels(now.server)).some(m => m.id === model)) throw new MethodError('model_not_found', `This account does not have the model ${model}`, {path: '/model'}); },
  };
  const accounts = new Accounts({file: join(home, 'accounts.json'), root: files.root, gate, log, free, signIn: other, move: provider ? () => {} : files.move,
    status: async id => id === accounts.selected ? now.account.status() : null,
    async logout(id) {
      // A new key may still wait there for the running turns.
      if (id === accounts.selected) { files.drop(id); if ((await now.account.status()).state !== 'login_required') await now.account.logout(); return; }
      // It goes from here in any case, also when OpenAI does not answer.
      try { await (await other(id)).logout(); } catch (e) { log(`an account was not signed out at OpenAI: ${e.code ?? e.message}`); } finally { await free(id); }
    },
    async use(from, to) {
      if (!files.has(to)) throw new MethodError('not_logged_in', 'Nobody is signed in to this account');
      await now.server.restart(() => files.move(from, to));
      now.account.replaced();
    },
    async interrupt() { now.images.interruptAll(); await now.sessions.interruptAll(); }, ...keys});
  accounts.onChange(() => { now.sessions?.accountChanged(); onStatus({}, {}); });
  let valid = true;
  if (provider) { valid = await provider.prepare(accounts.selected); provider.use(accounts.selected); }
  const server = now.server = new AppServer({home, log, ...(provider ? {launch: () => provider.launch()} : {})});
  now.account = provider ? new KeyAccount({key: () => provider.key(accounts.selected), remove: () => server.restart(() => provider.remove(accounts.selected))}) : new Account(server, {networkAllowed});
  const models = provider ? async () => provider.models(accounts.defaults.model) : () => listModels(server);
  // Every call tries again, so what does not start must not stay.
  try {
    const backend = await start({server, runtime, home, publish, limits, onStatus, models, configured: () => config, gate, accounts, now, log});
    if (!valid) now.account.expired();
    if (!provider) return backend;
    return {...backend,
      async reconfigure(next) { config = next; provider.configure(next); if (provider.key(accounts.selected)) await accounts.refresh(); }};
  } catch (e) { await server.stop(); throw e; }
}

async function start({server, runtime, home, publish, limits, onStatus, models, configured, gate, accounts, now, log}) {
  const {account} = now, index = new SessionIndex(join(home, 'sessions.sqlite')), exec = new ExecBridge(server, {log}), gateway = new McpGateway({log});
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
  const images = now.images = new Images({server, home, slot: () => sessions.slot(), gate, log});
  const draw = async (lease, args, signal) => {
    const files = await leaseFiles(lease);
    try { return await images.drawTo({...args, files, signal}); } finally { files.close(); }
  };
  const sessions = now.sessions = new Sessions({server, index, exec, gate, gateway, limits, publish, readLease, draw, project: createProject(), onExpired: () => account.expired(), models, defaults: () => accounts.defaults, log});
  clearWindows(log);
  account.onChange(() => sessions.accountChanged());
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
    transfer: createTransfer({provider: configured, usage: row => sessions.usage(row.session) ?? row.state.usage}),
    server, account, accounts, index, sessions, images, reads: createReads({server, index, running: s => sessions.running(s), usage: s => sessions.usage(s)}),
    status: async () => ({...await account.status(), ...(accounts.switching ? {switching: {turns: accounts.switching.turns}} : {}), version: server.version}),
    models,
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
    async stop(options) { stopped = true; clearInterval(daily); await Promise.all([...windows].map(end => end())); await sessions.stop(options); await Promise.all([accounts.cancel(), exec.stop(), gateway.stop(), server.stop()]); index.close(); },
  };
}
