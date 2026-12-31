// The sessions of the account at work: loading, turns, events. One message at a time per session; the state of a turn
// follows the notifications of Codex, because they may come before the answer to the request that caused them.
import { createWriteStream, statSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { isDeepStrictEqual } from 'node:util';
import { Gate } from '@flinbein/pappai-agent-kit/accounts';
import { MethodError } from '@flinbein/pappai-agent-kit/runtime';
import { sessionSettings } from '@flinbein/pappai-agent-kit/config';
import { HANDOFF, serviceInstructions } from '@flinbein/pappai-agent-kit/instructions';
import { RESTARTED, errorText } from './read.mjs';
import { fileFrom, newId, pathFor } from './transfer.mjs';

const CHANGED_MS = 150, PREVIEW = 200, BEGIN_MS = 30_000, MODELS_MS = 5 * 60_000, REFUSED_MS = 60 * 60_000, MODELS_KEPT = 100;
const STATUS = {completed: 'completed', interrupted: 'interrupted', failed: 'failed'};
const NO_PROJECT = {config: () => ({}), prepare: async () => ({roots: [], hidden: [], warnings: []})};
/** A message is a text, or the items {type: 'text', text} and {type: 'image', url} with a data URL. */
const itemsOf = input => typeof input === 'string' ? [{type: 'text', text: input}] : input;
const previewOf = input => [...itemsOf(input).map(i => (i.text ?? '').slice(0, 20 * PREVIEW)).join(' ').trim().replace(/\s+/g, ' ')].slice(0, PREVIEW).join('') || 'Image';
const isFinal = item => item.type === 'agentMessage' && (item.phase == null || item.phase === 'final_answer');

/** @typedef {{mcpLease: string | null, mcp: {node: string, tools?: object}[], pappai: boolean, imagegen?: boolean}} Access  what the APP that is called adds to a session */

/** Whether the instructions of a session are in its history. Those of an imported one follow with its first turn here. */
const knows = ({state}) => !!state.lastTurn && !state.untold;

export class Sessions {
  #o; #live = new Map(); #queues = new Map(); #generation = 0; #slots = 0; #leftovers = new Set(); #stopped = false;
  // Messages on their way to a turn: {stop} is set when somebody stops the turn before it has an ID.
  #sending = new Map();
  // How many windows show a session; it stays loaded for them.
  #held = new Map();
  // The lease that a window lends to an unbound session, while the window is open.
  #lent = new Map();
  // Windows that are closing just now.
  #taking = new Map();
  // Tasks without a session: {lease, failure, stop()}.
  #tasks = new Set();

  /**
   * @param {object} options
   * @param {Gate} [options.gate]  what begins a turn goes through it
   * @param {() => {maxSessionSize: number, maxActiveTurns: number}} options.limits
   * @param {() => {model?: string, effort?: string}} [options.defaults]  the model of the account in use, for sessions without a choice
   * @param {(of: {owner: string | null, lessor: string | null}, name: string, data: object) => void} options.publish
   * @param {(lease: string, args: object, signal: AbortSignal) => Promise<object>} options.draw  makes an image for an agent, with the files of its lease
   * @param {(lease: string) => Promise<void>} options.readLease  throws lease_revoked or lease_suspended
   */
  constructor(options) {
    this.#o = {project: NO_PROJECT, defaults: () => ({}), idleMs: 10 * 60_000, onExpired: () => {}, gate: new Gate(), log: m => console.error(m), ...options};
    const {server} = options;
    const on = (method, handle) => server.on(method, p => { const live = this.#live.get(p.threadId); if (live) handle(live, p); });
    on('turn/started', (live, {turn}) => this.#begin(live, turn.id));
    on('turn/completed', (live, {turn}) => this.#end(live, turn));
    on('item/started', (live, {turnId, item}) => { live.running.set(item.id, {turnId, item}); this.#changed(live); });
    on('item/completed', (live, {turnId, item}) => {
      live.running.delete(item.id);
      if (isFinal(item) && live.turn?.id === turnId) live.turn.output = item.text;
      this.#changed(live);
    });
    on('thread/tokenUsage/updated', (live, {tokenUsage: u}) => { live.usage = {tokens: u.last.totalTokens, window: u.modelContextWindow}; });
    server.on('lost', () => {
      this.#generation++;
      for (const live of this.#live.values()) if (live.turn) this.#cut(live);
    });
  }

  get loaded() { return this.#live.size; }
  /** How many turns run in sessions. Tasks are inside of the gate. */
  get turns() { return [...this.#live.values()].filter(l => l.turn && !l.hidden).length; }
  /** Actions that have not ended, as entries of the history. */
  running(session) { return [...this.#live.get(session)?.running.values() ?? []].filter(({item}) => item.type !== 'userMessage' && item.type !== 'agentMessage'); }

  /** {tokens, window} after the last answer of the model, also inside a turn; null when it is not loaded. */
  usage(session) { return this.#live.get(session)?.usage ?? null; }

  #queue(session, run) {
    const next = (this.#queues.get(session) ?? Promise.resolve()).then(run);
    const settled = next.catch(() => {}).then(() => { if (this.#queues.get(session) === settled) this.#queues.delete(session); });
    this.#queues.set(session, settled);
    return next;
  }
  #publish(live, name, data) { if (!live.hidden) this.#o.publish(live, name, {session: live.session, ...data}); }
  #changed(live) { live.timer ??= setTimeout(() => this.#flush(live), CHANGED_MS); }
  #flush(live) {
    if (!live.timer) return;
    clearTimeout(live.timer);
    live.timer = null;
    this.#publish(live, 'session.changed', {});
  }

  // ---- Models

  #models = null;
  /** Models that Codex lists and refused all the same, with the time. */
  #refused = new Map();
  /** Another account has other models. */
  accountChanged() { this.#models = null; this.#refused.clear(); }
  /** The models of the account, or null when Codex does not tell. */
  async #offered() {
    if (!this.#o.models) return null;
    if (!this.#models || Date.now() - this.#models.at > MODELS_MS) {
      const made = this.#models = {at: Date.now(), list: this.#o.models()};
      made.list.catch(() => { if (this.#models === made) this.#models = null; });
    }
    return this.#models.list.catch(() => null);
  }
  /**
   * What the next turn works with: the model of the session, else that of the account in use, else the default of the provider.
   * The choice itself stays. {settings, given}: given means that the session has no choice and the account gave the model.
   */
  async #usable(settings, live) {
    const preset = this.#o.defaults(), row = this.#o.index.get(live.session);
    // Without any choice Codex stays with the default of the time when the thread was made. The model of an account is no such default.
    const model = settings.model ?? preset.model ?? (live.own === row?.state.accountModel ? undefined : live.own);
    const models = await this.#offered(), listed = id => models.find(m => m.id === id), refused = id => Date.now() - (this.#refused.get(id) ?? -Infinity) < REFUSED_MS;
    const using = m => ({settings: {...settings, model: m.id, ...this.#effort(m, settings.effort, preset.effort)}, given: !settings.model && m.id === preset.model});
    if (settings.model || !preset.model) {
      if (!models || (model && listed(model) && !refused(model))) {
        const {efforts = [], defaultEffort} = (models && settings.model && listed(model)) || {};
        return {settings: settings.effort && defaultEffort && !efforts.includes(settings.effort) ? {...settings, effort: defaultEffort} : settings, given: false};
      }
    } else if (!models) return {settings: {...settings, model, ...(settings.effort ?? preset.effort ? {effort: settings.effort ?? preset.effort} : {})}, given: true};
    const own = preset.model && listed(preset.model), other = models.find(m => m.isDefault);
    if (own && !refused(own.id)) return using(own);
    if (other && other.id !== model) return using(other);
    // Where it is the only one it is asked again.
    if (own) return using(own);
    if (preset.model && !other) throw new MethodError('model_not_found', `The provider does not have the model "${preset.model}" of this account any more. Choose another one for the account`);
    return {settings, given: false};
  }
  /** Codex keeps the effort of the last turn unless it is told another one. */
  #effort({efforts, defaultEffort}, ...wanted) {
    const effort = wanted.find(e => e && efforts.includes(e)) ?? defaultEffort;
    return {effort};
  }
  /** Remembers which model a session works with when it is not the chosen one. Returns what to tell about it, once. */
  #using(session, {chosen, model, given}) {
    const row = this.#o.index.get(session), usedModel = model === chosen ? undefined : model, accountModel = given ? model : undefined;
    if (!row || (row.state.usedModel === usedModel && row.state.accountModel === accountModel)) return null;
    const told = row.state.usedModel === usedModel;
    this.#o.index.update(session, {state: {...row.state, usedModel, accountModel}});
    return usedModel && !told ? `The account does not have the model "${chosen}". This session works with "${usedModel}" until it is back or another one is chosen` : null;
  }

  // ---- Turns

  #begin(live, id) {
    if (live.turn?.id === id || live.last?.turn === id) return;
    live.turn = {id, model: live.model, output: undefined, done: Promise.withResolvers()};
    live.begun?.(id);
    live.env?.busy(true);
    clearTimeout(live.idle);
    if (!live.hidden) this.#o.index.update(live.session, {turn: id, updatedAt: Date.now()});
    this.#publish(live, 'session.turn', {turn: id, state: 'working'});
  }
  #end(live, turn) {
    this.#begin(live, turn.id);
    if (live.turn?.id !== turn.id) return;
    const status = STATUS[turn.status] ?? 'failed', info = turn.error?.codexErrorInfo;
    if (info === 'unauthorized' || Object.values(typeof info === 'object' && info || {}).some(v => v?.httpStatusCode === 401)) this.#o.onExpired();
    let error = status === 'failed' ? errorText(turn.error) : null;
    if (info === 'modelNotFound' && live.model) {
      this.#refused.set(live.model, Date.now());
      error += '. The next turn uses the default model of the account. Send the message again';
    }
    this.#finish(live, {turn: turn.id, status, ...(status === 'completed' && live.turn.output !== undefined ? {output: live.turn.output} : {}), ...(error !== null ? {error} : {}), ...(live.turn.model ? {model: live.turn.model} : {})}, info);
  }
  #cut(live) {
    if (!live.hidden) this.#o.index.cut(live.session);
    this.#finish(live, {turn: live.turn.id, status: 'failed', error: RESTARTED}, undefined, true);
  }
  /** cut: Codex went away in the turn, perhaps before it wrote the instructions down. */
  #finish(live, result, info, cut = false) {
    const {done, model} = live.turn;
    live.turn = null; live.last = result; live.info = info;
    live.running.clear();
    live.env?.busy(false);
    if (!live.hidden) {
      const row = this.#o.index.get(live.session);
      const {untold, ...told} = row?.state ?? {}, state = cut && untold ? {...told, untold} : told;
      if (row) this.#o.index.update(live.session, {turn: null, updatedAt: Date.now(), state: {...state, lastTurn: result.turn, ...(live.usage ? {usage: live.usage} : {}),
        ...(model ? {models: Object.fromEntries([...Object.entries(row.state.models ?? {}), [result.turn, model]].slice(-MODELS_KEPT))} : {})}});
    }
    this.#changed(live);
    this.#flush(live);
    const {turn, status, output, error} = result;
    this.#publish(live, 'session.turn', {turn, state: 'ended', status, ...(error !== undefined ? {error} : {})});
    this.#publish(live, 'session.turn.output', result);
    done.resolve(result);
    this.#o.gate.changed();
    this.#rest(live);
  }
  /** At the start: turns that ran when the APP died. */
  recover() {
    for (const row of this.#o.index.working()) {
      const data = {session: row.session, turn: row.turn, status: 'failed', error: RESTARTED};
      this.#o.index.cut(row.session);
      this.#o.index.update(row.session, {state: {...row.state, lastTurn: row.turn}});
      this.#o.publish(row, 'session.turn', {...data, state: 'ended'});
      this.#o.publish(row, 'session.turn.output', data);
    }
  }
  /** The result of a turn that was sent here and has not been followed by another one. */
  async wait(session, turn) {
    const live = this.#live.get(session);
    if (live?.turn?.id === turn) return live.turn.done.promise;
    if (live?.last?.turn === turn) return live.last;
    throw new MethodError('agent.turn_not_found', 'The turn does not run');
  }

  // ---- Loading

  #rest(live) {
    clearTimeout(live.idle);
    if (live.hidden || this.#held.has(live.session)) return;
    live.idle = setTimeout(() => void this.#queue(live.session, () => { if (!live.turn && this.#live.get(live.session) === live) return this.#unload(live); }).catch(() => {}), this.#o.idleMs);
    live.idle.unref();
  }
  async #unload(live) {
    clearTimeout(live.idle);
    this.#flush(live);
    this.#live.delete(live.session);
    live.env?.close();
    live.link.close();
    if (live.generation === this.#generation) await this.#o.server.rpc('thread/unsubscribe', {threadId: live.session}).catch(() => {});
  }
  /** The connections that a session needs, before Codex knows of it. */
  async #open({owner, lessor = null, lease, settings, access, envKey, names, hidden = false}) {
    this.#running();
    const link = await this.#o.gateway.open({lease, mcpLease: access.mcpLease, mcp: access.mcp, pappai: access.pappai, names,
      // Without a lease there is no file to draw into.
      draw: access.imagegen && lease ? (args, signal) => this.#o.draw(lease, args, signal) : null});
    const env = lease ? await this.#o.exec.open({lease, cwd: settings.cwd ?? '/tmp', ...(envKey ? {key: envKey} : {})}) : null;
    return {session: null, owner, lessor, hidden, access, link, env, turn: null, last: null, info: null, running: new Map(), timer: null, idle: null, usage: null, generation: -1};
  }
  #adopt(live, session) {
    live.session = session;
    live.generation = this.#generation;
    live.link.bind(session);
    live.env?.bind(session);
    this.#live.set(session, live);
    this.#rest(live);
  }
  #config(settings, live, hidden) {
    return {mcp_servers: live.link.config(), ...this.#o.project.config(settings, hidden), ...(settings.effort ? {model_reasoning_effort: settings.effort} : {})};
  }
  #instructions(settings, access) { return [serviceInstructions({pappai: access.pappai, mcp: access.mcp.length > 0}), settings.instructions].filter(Boolean).join('\n\n'); }

  async #load(row, access) {
    let live = this.#live.get(row.session);
    if (!isDeepStrictEqual(row.state.access, access)) { row = {...row, state: {...row.state, access}}; this.#o.index.update(row.session, {state: row.state}); }
    // Other connections since the last turn: they count from the next one.
    if (live && !live.turn && !isDeepStrictEqual(live.access, access)) { await this.#unload(live); live = null; }
    if (!live) {
      live = await this.#open({owner: row.owner, lessor: row.lessor, lease: this.#leaseOf(row), settings: row.settings, access, envKey: row.state.env, names: row.state.names});
      if (access.mcp.length) {
        const {link} = live, known = access.mcp.every(({node}) => row.state.names?.[node]);
        const checked = link.probe().then(mcp => {
          const now = this.#o.index.get(row.session);
          if (now) this.#o.index.update(row.session, {state: {...now.state, names: {...now.state.names, ...link.names}, mcp}});
        });
        // A connection that was here before has its name; only a new one is worth waiting for.
        if (known) checked.catch(() => {}); else await checked;
      }
    }
    if (live.generation !== this.#generation || this.#live.get(row.session) !== live) {
      const params = {threadId: row.session, excludeTurns: true, cwd: this.#o.server.emptyDir, config: this.#config(row.settings, live, row.state.hidden),
        // Codex writes the instructions down with the first turn; a restart before it would lose them.
        ...(knows(row) ? {} : {developerInstructions: this.#instructions(row.settings, access)})};
      try {
        for (let tries = 0; ; tries++) {
          try { live.own = (await this.#o.server.rpc('thread/resume', params)).model; break; } catch (e) {
            if (tries >= 20 || !/is closing/.test(e.message)) throw e;
            await new Promise(r => setTimeout(r, 50));
          }
        }
      } catch (e) { if (this.#live.get(row.session) !== live) { live.link.close(); live.env?.close(); } throw e; }
      this.#adopt(live, row.session);
    }
    return live;
  }

  // ---- What the callers ask for

  #running() { if (this.#stopped) throw new MethodError('account_unavailable', 'This APP does not hold its account any more'); }
  #free() { if (this.#slots + [...this.#live.values()].filter(l => l.turn).length >= this.#o.limits().maxActiveTurns) throw new MethodError('agent.busy', 'Too many turns run in this account'); }

  /** Takes one of the turns of the account for work outside of a session, or throws agent.busy. Returns the function that gives it back. */
  slot() {
    this.#running();
    this.#free();
    this.#slots++;
    let held = true;
    return () => { if (held) { held = false; this.#slots--; } };
  }

  /** Starts a turn; a slot is held until Codex has answered. */
  async #start(live, settings, input, {outputSchema, clientId} = {}) {
    this.#running();
    this.#free();
    this.#slots++;
    try {
      const choice = settings.model, own = live.own;
      let given;
      ({settings, given} = await this.#usable(settings, live));
      live.model = settings.model ?? own;
      live.given = given;
      // A default that follows the model of another account replaces nothing that was chosen.
      live.chosen = choice ?? (given || own === this.#o.index.get(live.session)?.state.accountModel ? live.model : own);
      await live.env?.ensure();
      const {turn} = await this.#o.server.rpc('turn/start', {threadId: live.session, input: itemsOf(input), ...(clientId ? {clientUserMessageId: clientId} : {}), environments: live.env ? [live.env.selection] : [], sandboxPolicy: {type: 'externalSandbox'},
        ...(settings.model ? {model: settings.model} : {}), ...(settings.effort ? {effort: settings.effort} : {}), ...(outputSchema ? {outputSchema} : {})});
      live.own = live.model;
      this.#begin(live, turn.id);
      if (this.#sending.get(live.session)?.stop) await this.interrupt(live);
      return turn.id;
    } finally { this.#slots--; }
  }

  /** lent: a session without a lease of its own, already open in the window that lends this one. */
  create(what) { return this.#create(what); }
  /** As create(), with the conversation of a package. */
  async import({head, lines, signal: _, ...what}) {
    const made = await this.#create(what, thread => this.#filled(thread, head, lines));
    // No window has it open yet.
    if (what.lent) await this.takeBack(made.session);
    return made;
  }
  /** Puts a file with the conversation in the place of the thread that was made for it. Codex reads it when the thread is resumed. */
  async #filled(made, head, lines) {
    const session = newId(), path = pathFor(made, session), found = {preview: null};
    try { await pipeline(Readable.from(fileFrom(made, session, head, lines, found, this.#o.limits().maxSessionSize)), createWriteStream(path, {mode: 0o600})); } catch (e) { await rm(path, {force: true}); throw e; }
    return {session, path, ...found};
  }
  async #create({owner = null, lessor = null, lease: own, lent, title = null, settings, access, strict = false}, fill = null) {
    const lease = own ?? lent;
    if (!own) lessor = null;
    await this.#o.readLease(lease);
    const live = await this.#open({owner, lessor, lease, settings, access});
    // A window shows it before the first turn.
    const first = settings.model ?? this.#o.defaults().model;
    let session = null, filled = null;
    try {
      const mcp = await live.link.probe(), missing = mcp.filter(m => !m.ok);
      if (strict && missing.length) throw new MethodError('mcp_unavailable', `MCP connections are not available: ${missing.map(m => m.node).join(', ')}`, {mcp: missing.map(({node, error}) => ({node, ...error}))});
      const {roots, hidden, warnings} = await this.#o.project.prepare({lease, settings, environment: live.env.selection.environmentId});
      const params = {cwd: this.#o.server.emptyDir, ...(first ? {model: first} : {}), developerInstructions: this.#instructions(settings, access), config: this.#config(settings, live, hidden)};
      const {thread, model} = await this.#o.server.rpc('thread/start', {...params, environments: [], ...(roots.length ? {selectedCapabilityRoots: roots} : {})});
      session = thread.id;
      live.own = model;
      // Without a name Codex writes the thread only with its first turn, and a restart would lose the session.
      await this.#o.server.rpc('thread/name/set', {threadId: session, name: title || '-'});
      if (fill) {
        filled = await fill({session, path: thread.path});
        live.own = (await this.#o.server.rpc('thread/resume', {...params, threadId: filled.session, excludeTurns: true})).model;
        await this.#o.server.rpc('thread/name/set', {threadId: filled.session, name: title || '-'});
        const made = session;
        session = filled.session;
        this.#leftovers.add(made);
        void this.sweep().catch(() => {});
      }
      const {path = thread.path, preview = null, lastTurn} = filled ?? {};
      this.#o.index.add({session, owner, lessor, lease: own ?? null, mcpLease: access.mcpLease, title, preview: preview === null ? null : previewOf(preview), settings, state: {path, ...(lastTurn ? {lastTurn, imported: lastTurn, untold: true} : {}), env: live.env.selection.environmentId, names: live.link.names, mcp, hidden, access}});
      if (!own) this.#lent.set(session, lent);
      this.#adopt(live, session);
      await this.#confirm(session, lease);
      this.#publish(live, 'sessions.changed', {change: 'created'});
      return {session, mcp, ...(warnings.length ? {warnings} : {})};
    } catch (e) {
      live.link.close(); live.env?.close();
      for (const thread of new Set([session, filled?.session])) if (thread) await this.#o.server.rpc('thread/delete', {threadId: thread}).catch(() => {});
      if (filled) await rm(filled.path, {force: true}).catch(() => {});
      throw e;
    }
  }

  /** The lease may have been closed before the index knew the session. */
  async #confirm(session, lease) {
    try { await this.#o.readLease(lease); } catch (e) {
      if (e.code !== 'lease_revoked') return;
      await this.delete({session});
      throw e;
    }
  }

  send(row, {signal, ...message}) {
    return this.#o.gate.pass(() => this.#queue(row.session, async () => {
      this.#sending.set(row.session, {stop: false});
      try { return await this.#send(row, message); } finally { this.#sending.delete(row.session); }
    }), {key: row.session, signal});
  }
  async #send({session}, {input, turn, access, clientId}) {
    const row = this.#o.index.get(session);
    if (!row) throw new MethodError('agent.session_not_found', 'No such session');
    await this.#o.readLease(this.#leaseOf(row));
    let live = this.#live.get(session);
    if (turn !== undefined && turn !== 'new' && live?.turn?.id !== turn) throw new MethodError('agent.turn_ended', 'The turn has ended');
    if (live?.turn) {
      if (turn === 'new') throw new MethodError('agent.busy', 'A turn is running', {turn: live.turn.id});
      const {id, done} = live.turn;
      try { await this.#o.server.rpc('turn/steer', {threadId: session, expectedTurnId: id, input: itemsOf(input), ...(clientId ? {clientUserMessageId: clientId} : {})}); return {turn: id, started: false}; } catch (e) {
        if (!/no active turn|expected active turn/.test(e.message)) throw e;
        if (turn !== undefined) throw new MethodError('agent.turn_ended', 'The turn has ended');
      }
      // It ended in the meantime; its events go first.
      await done.promise;
    }
    return this.#o.gate.enter(() => this.#next(row, {input, access, clientId}));
  }
  /** A message that starts a turn. */
  async #next(row, {input, access, clientId}) {
    const {session} = row;
    if (row.state.path) { let size = 0; try { size = statSync(row.state.path).size; } catch { /* no file yet */ }
      if (size >= this.#o.limits().maxSessionSize) throw new MethodError('agent.session_too_large', 'The session is too large. Start a new one from agent.session.handoff'); }
    this.#free();
    const live = await this.#load(row, access);
    const id = await this.#start(live, row.settings, input, {clientId}), told = this.#using(session, live);
    if (row.preview === null) this.#o.index.update(session, {preview: previewOf(input)});
    return {turn: id, started: true, ...(told ? {warnings: [told]} : {})};
  }

  async run(row, {timeoutMs, signal, ...message}) {
    const {turn} = await this.send(row, {...message, signal});
    const done = this.wait(row.session, turn);
    let timer;
    const limits = [done];
    if (timeoutMs) limits.push(new Promise(r => { timer = setTimeout(r, timeoutMs, {turn, status: 'working'}); }));
    if (signal) limits.push(new Promise(r => signal.addEventListener('abort', () => r({turn, status: 'working'}), {once: true})));
    try { return await Promise.race(limits); } finally { clearTimeout(timer); }
  }

  async interrupt({session}) {
    this.#o.gate.drop(session);
    const live = this.#live.get(session), sending = this.#sending.get(session);
    if (!live?.turn) { if (sending) sending.stop = true; return; }
    const {id} = live.turn;
    // Codex names a turn a little before it can be interrupted.
    for (let tries = 0; ; tries++) {
      try { await this.#o.server.rpc('turn/interrupt', {threadId: session, turnId: id}); return; } catch (e) {
        if (live.turn?.id !== id) return;
        if (tries >= 100 || !/no active turn/.test(e.message)) throw e;
        await new Promise(r => setTimeout(r, 20));
      }
    }
  }

  /** For a switch of the account that does not wait. */
  async interruptAll() {
    for (const task of this.#tasks) { task.failure ??= new MethodError('agent.turn_failed', 'The turn was interrupted by a switch of the account'); task.stop(); }
    const sessions = new Set([...this.#sending.keys(), ...[...this.#live.values()].filter(l => l.turn && !l.hidden).map(l => l.session)]);
    await Promise.all([...sessions].map(session => this.interrupt({session})));
  }

  /** Loads a session and keeps it loaded, for a window that shows it. Returns the function that lets it go. */
  async attach({session}, access) {
    this.#held.set(session, (this.#held.get(session) ?? 0) + 1);
    let held = true;
    const detach = () => {
      if (!held) return;
      held = false;
      const left = this.#held.get(session) - 1;
      if (left) { this.#held.set(session, left); return; }
      this.#held.delete(session);
      const live = this.#live.get(session);
      if (live && !live.turn) this.#rest(live);
    };
    try {
      await this.#queue(session, async () => {
        const row = this.#o.index.get(session);
        if (!row) throw new MethodError('agent.session_not_found', 'No such session');
        await this.#o.readLease(this.#leaseOf(row));
        const live = await this.#load(row, access);
        clearTimeout(live.idle);
      });
    } catch (e) { detach(); throw e; }
    return detach;
  }

  /** Replaces the history that the model sees by a summary, in a turn of its own. Returns the turn when it has begun. */
  compact({session}, {access, signal}) {
    return this.#o.gate.pass(() => this.#queue(session, () => this.#o.gate.enter(async () => {
      const row = this.#o.index.get(session);
      if (!row) throw new MethodError('agent.session_not_found', 'No such session');
      await this.#o.readLease(this.#leaseOf(row));
      const running = this.#live.get(session)?.turn;
      if (running) throw new MethodError('agent.busy', 'A turn is running', {turn: running.id});
      this.#free();
      const live = await this.#load(row, access), {promise, resolve, reject} = Promise.withResolvers(), {settings: {model, effort}} = await this.#usable(row.settings, live);
      live.model = model ?? live.own;
      if (model !== row.settings.model) await this.#o.server.rpc('thread/settings/update', {threadId: session, model, ...(effort ? {effort} : {})});
      // Codex answers before it names the turn. Until then a message would meet a turn that nobody knows.
      const timer = setTimeout(() => reject(new MethodError('agent.environment_failed', 'The compaction did not begin')), BEGIN_MS);
      live.begun = resolve;
      try { await this.#o.server.rpc('thread/compact/start', {threadId: session}); return {turn: await promise}; } finally { clearTimeout(timer); live.begun = null; }
    })), {key: session, signal});
  }

  async rename(row, title) {
    await this.#o.server.rpc('thread/name/set', {threadId: row.session, name: title || '-'});
    this.#o.index.update(row.session, {title});
    this.#o.publish(row, 'sessions.changed', {session: row.session, change: 'updated'});
  }
  async set(row, settings) {
    this.#o.index.update(row.session, {settings: sessionSettings(row.settings, settings)});
    // For the terminals that show it; the next turn takes the settings from the index.
    if (this.#live.get(row.session)?.generation === this.#generation) await this.#o.server.rpc('thread/settings/update', {threadId: row.session, ...settings}).catch(e => this.#o.log(`the settings of a session were not shown: ${e.code}`));
    this.#o.publish(row, 'sessions.changed', {session: row.session, change: 'updated'});
  }

  /** The turns from the last to this one, or null when it is not there. */
  async #since(session, turn) {
    const ids = [];
    for (let cursor = null; ; ) {
      const page = await this.#o.server.rpc('thread/turns/list', {threadId: session, limit: 100, itemsView: 'notLoaded', ...(cursor ? {cursor} : {})});
      for (const {id} of page.data) { ids.push(id); if (id === turn) return ids; }
      if (!(cursor = page.nextCursor)) return null;
    }
  }
  /** The part of a session that a copy may take: up to a turn, or everything before the running one. */
  #part(row, turn) { return turn ? {lastTurnId: turn} : row.turn ? {beforeTurnId: row.turn} : {}; }

  async fork({session}, {turn, title, settings = {}, access}) {
    const row = this.#o.index.get(session), lease = this.#leaseOf(row);
    await this.#o.readLease(lease);
    if (turn === row.turn && turn) throw new MethodError('agent.busy', 'This turn is running');
    const since = turn ? await this.#since(session, turn) : null, {imported} = row.state;
    if (turn && !since) throw new MethodError('agent.turn_not_found', 'No such turn in this session');
    const merged = sessionSettings(row.settings, settings);
    const live = await this.#open({owner: row.owner, lessor: row.lessor, lease, settings: merged, access, names: row.state.names});
    // The instructions came after what was imported.
    const lastTurn = turn ?? row.state.lastTurn, early = !!imported && !!since?.includes(imported), told = knows(row) && !early;
    let fork = null;
    try {
      const mcp = await live.link.probe();
      const {thread, model} = await this.#o.server.rpc('thread/fork', {threadId: session, ...this.#part(row, turn), excludeTurns: true, cwd: this.#o.server.emptyDir, ...(merged.model ? {model: merged.model} : {}), config: this.#config(merged, live, row.state.hidden),
        // Codex writes the instructions down with the first turn; without one there is nothing to copy.
        ...(told ? {} : {developerInstructions: this.#instructions(merged, access)})});
      fork = thread.id;
      live.own = model;
      await this.#o.server.rpc('thread/name/set', {threadId: fork, name: title || row.title || '-'});
      // The instructions of a fork are those of its source; new ones follow the history.
      if (settings.instructions && told) await this.#o.server.rpc('thread/inject_items', {threadId: fork, items: [{type: 'message', role: 'developer', content: [{type: 'input_text', text: settings.instructions}]}]});
      this.#o.index.add({session: fork, owner: row.owner, lessor: row.lessor, lease: row.lease, mcpLease: access.mcpLease, title: title ?? row.title, preview: row.preview, settings: merged,
        state: {path: thread.path, env: live.env.selection.environmentId, names: live.link.names, mcp, hidden: row.state.hidden, access, forkedFrom: session, ...(lastTurn ? {lastTurn} : {}), ...(imported ? {imported: early ? turn : imported} : {}), ...(row.state.untold || early ? {untold: true} : {})}});
      if (!row.lease) this.#lent.set(fork, lease);
      this.#adopt(live, fork);
      await this.#confirm(fork, lease);
      this.#publish(live, 'sessions.changed', {change: 'created'});
      return {session: fork, mcp};
    } catch (e) {
      live.link.close(); live.env?.close();
      if (fork) await this.#o.server.rpc('thread/delete', {threadId: fork}).catch(() => {});
      throw e;
    }
  }

  /** Ends the turn and takes the session out of Codex. */
  async #halt(live) {
    if (live.turn) {
      const {done} = live.turn;
      await this.interrupt(live).catch(() => {});
      let timer;
      await Promise.race([done.promise, new Promise(r => { timer = setTimeout(r, 5000); })]);
      clearTimeout(timer);
      if (live.turn) this.#finish(live, {turn: live.turn.id, status: 'interrupted'});
    }
    await this.#unload(live);
  }

  delete({session}, still = () => true) {
    this.#o.gate.drop(session);
    return this.#queue(session, async () => {
      const row = this.#o.index.get(session), live = this.#live.get(session);
      if (!row || !still()) return;
      if (live) await this.#halt(live);
      this.#lent.delete(session);
      this.#o.index.remove(session);
      this.#o.publish(row, 'sessions.changed', {session, change: 'deleted'});
      this.#leftovers.add(session);
      await this.sweep();
    });
  }
  /** Codex refuses to delete a thread while a fork reads its history; it goes with the last of them. */
  async sweep(threads = []) {
    for (const thread of threads) this.#leftovers.add(thread);
    for (let again = true; again; ) {
      again = false;
      for (const thread of [...this.#leftovers]) {
        try { await this.#o.server.rpc('thread/delete', {threadId: thread}); } catch (e) {
          if (/still references/.test(e.message)) continue;
          if (!/not (found|loaded)|no rollout/i.test(e.message)) { this.#o.log(`a deleted session stays with Codex: ${e.code}`); continue; }
        }
        this.#leftovers.delete(thread);
        again = this.#leftovers.size > 0;
      }
    }
  }

  // ---- Tasks without a session

  /** One turn in a thread that Codex does not write down. */
  async #aside(task, live, params, method, {input, settings, outputSchema, signal}) {
    try {
      const {thread, model} = await this.#o.server.rpc(method, {cwd: this.#o.server.emptyDir, ephemeral: true, ...params});
      live.own = model;
      this.#adopt(live, thread.id);
      if (task.failure) throw task.failure;
      const id = await this.#start(live, settings, input, {outputSchema});
      const stop = () => void this.interrupt({session: thread.id}).catch(() => {});
      task.stop = stop;
      signal?.addEventListener('abort', stop, {once: true});
      if (signal?.aborted || task.failure) stop();
      const result = await this.wait(thread.id, id);
      signal?.removeEventListener('abort', stop);
      if (task.failure) throw task.failure;
      if (result.status === 'completed') return result.output ?? '';
      if (live.info === 'contextWindowExceeded') throw new MethodError('agent.input_too_large', 'The input does not fit into the context of the model');
      throw new MethodError('agent.turn_failed', result.error ?? 'The turn was interrupted');
    } finally {
      if (live.session) await this.#unload(live); else { live.link.close(); live.env?.close(); }
    }
  }

  /** Runs a task that ends with its lease. */
  async #task(lease, run) {
    const task = {lease, failure: null, stop() {}};
    this.#tasks.add(task);
    try { return await run(task); } finally { this.#tasks.delete(task); }
  }
  #failTasks(lease, error) { for (const task of this.#tasks) if (task.lease === lease) { task.failure ??= error; task.stop(); } }

  /** Waits for a switch of the account, which then waits for the task. */
  #inTurn(signal, run) { return this.#o.gate.pass(() => this.#o.gate.enter(run), {signal}); }
  execute(options) { return this.#inTurn(options.signal, () => this.#begun(options)); }
  async #begun({lease = null, access, ...options}) {
    this.#free();
    // Without a lease there are no rights that the tools of pappai could use.
    return this.#task(lease, task => this.#execute(task, {...options, lease, access: lease ? access : {...access, pappai: false}}));
  }
  async #execute(task, {input, lease, settings, access, resultSchema, strict = false, signal}) {
    if (lease) await this.#o.readLease(lease);
    const live = await this.#open({owner: null, lease, settings, access, hidden: true});
    let params;
    try {
      const mcp = await live.link.probe(), missing = mcp.filter(m => !m.ok);
      if (strict && missing.length) throw new MethodError('mcp_unavailable', `MCP connections are not available: ${missing.map(m => m.node).join(', ')}`, {mcp: missing.map(({node, error}) => ({node, ...error}))});
      const {roots, hidden} = lease ? await this.#o.project.prepare({lease, settings, environment: live.env.selection.environmentId}) : {roots: [], hidden: []};
      params = {environments: [], ...(settings.model ? {model: settings.model} : {}), developerInstructions: this.#instructions(settings, access), config: this.#config(settings, live, hidden), ...(roots.length ? {selectedCapabilityRoots: roots} : {})};
    } catch (e) { live.link.close(); live.env?.close(); throw e; }
    const output = await this.#aside(task, live, params, 'thread/start', {input, settings, outputSchema: resultSchema, signal});
    if (!resultSchema) return {output};
    try { return {output: JSON.parse(output)}; } catch { throw new MethodError('agent.turn_failed', 'The result does not follow the schema'); }
  }

  handoff(row, {signal} = {}) { return this.#inTurn(signal, () => this.#handoff(row, signal)); }
  async #handoff({session}, signal) {
    const row = this.#o.index.get(session);
    const live = await this.#open({owner: null, lease: null, settings: row.settings, access: {mcpLease: null, mcp: [], pappai: false}, hidden: true});
    return this.#task(null, task => this.#aside(task, live, {threadId: session, ...this.#part(row), excludeTurns: true, config: this.#config(row.settings, live, row.state.hidden)}, 'thread/fork', {input: HANDOFF, settings: row.settings, signal}));
  }

  // ---- Leases

  /** With what a session works: its own lease, or the one that the window with an unbound session lends. */
  #leaseOf({session, lease}) {
    const works = lease ?? this.#lent.get(session);
    if (!works) throw new MethodError('lease_required', 'This session has no lease of its own. It works only in a terminal that was opened with your permissions');
    return works;
  }
  /** Opens an unbound session for a window. The same lease is the same window. */
  async lend(session, lease, {cwd} = {}) {
    // The next window of the same user may come before the last one is gone.
    await this.#taking.get(session)?.catch(() => {});
    return this.#queue(session, async () => {
      const row = this.#o.index.get(session);
      if (!row) throw new MethodError('agent.session_not_found', 'No such session');
      if (row.lease) throw new MethodError('invalid_input', 'This session has a lease of its own');
      const other = this.#lent.get(session);
      if (other && other !== lease) throw new MethodError('agent.session_in_use', 'This session is open in another window');
      await this.#o.readLease(lease);
      if (cwd !== undefined && cwd !== row.settings.cwd) {
        // The folder of a loaded session is part of its environment.
        const live = this.#live.get(session);
        if (live) await this.#halt(live);
        this.#o.index.update(session, {settings: {...row.settings, cwd}});
      }
      this.#lent.set(session, lease);
    });
  }
  /** The window is closed: nothing goes on with its lease. */
  takeBack(session) {
    const taking = this.#takeBack(session).finally(() => { if (this.#taking.get(session) === taking) this.#taking.delete(session); });
    this.#taking.set(session, taking);
    return taking;
  }
  async #takeBack(session) {
    // A message that is just being sent must not start a turn after this.
    await this.interrupt({session}).catch(() => {});
    await this.#queue(session, async () => {
      const live = this.#live.get(session);
      if (live) await this.#halt(live);
      this.#lent.delete(session);
    });
  }
  async sweepUnbound(days) {
    for (const row of this.#o.index.unbound(Date.now() - days * 864e5)) await this.delete(row, () => !this.#lent.has(row.session));
  }

  async leaseClosed(lease) {
    this.#failTasks(lease, new MethodError('lease_revoked', 'The lease of the task is closed'));
    await Promise.all(this.#o.index.byLease(lease).map(row => this.delete(row)));
  }
  async leaseSuspended(lease) {
    this.#failTasks(lease, new MethodError('lease_suspended', 'The lease of the task is suspended'));
    await Promise.all(this.#o.index.byLease(lease).map(row => this.interrupt(row).catch(() => {})));
  }

  /** finish: the APP goes on without its account, so the turns end now. Otherwise the next start tells their end. */
  async stop({finish = false} = {}) {
    this.#stopped = true;
    if (finish) for (const live of this.#live.values()) if (live.turn) this.#cut(live);
    for (const live of [...this.#live.values()]) { clearTimeout(live.timer); clearTimeout(live.idle); live.env?.close(); live.link.close(); }
  }
}
