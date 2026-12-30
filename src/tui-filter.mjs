// What the terminal program of Codex talks to instead of an app-server. It runs in the sandbox of a lease, so anything may
// come from there: a request gets only what is listed here, for sessions with the lease and the owner of the window. Turns
// go through Sessions like those of every other caller, and no parameter reaches Codex that is not named here.
import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { MethodError } from '@flinbein/pappai-agent-kit/runtime';
import { WebSocketServer } from 'ws';
import { MAX_REFERENCE_BYTES, imageInput, imageType } from './images.mjs';
import { realName, showModels, windowName } from './models.mjs';
import { RESTARTED } from './read.mjs';

const NO_SHELL = 'Commands with ! do not run here. Ask the agent to run them.';
// The same in every answer: Codex compares them and refuses a copy with other rights.
const SANDBOX = {type: 'externalSandbox', networkAccess: 'enabled'};
const UUID = /^[0-9a-f-]{36}$/i;
// A program that has gone wrong, or is not Codex, must not take the memory of all sessions.
const MB = 2 ** 20, MAX_PICTURES = 40 * MB, MAX_MESSAGE = 64 * MB, MAX_HEARD = 64 * MB, MAX_REQUESTS = 64, MAX_UNREAD = 64 * MB, MAX_CONNECTIONS = 8;

// News of a session that a terminal shows. Everything else stays here.
const NEWS = new Set(['error', 'warning', 'thread/status/changed', 'thread/readState/changed', 'thread/name/updated', 'thread/settings/updated', 'thread/tokenUsage/updated', 'thread/compacted',
  'turn/started', 'turn/completed', 'turn/diff/updated', 'turn/plan/updated', 'item/started', 'item/completed', 'item/agentMessage/delta', 'item/plan/delta', 'item/commandExecution/outputDelta',
  'item/commandExecution/terminalInteraction', 'item/fileChange/outputDelta', 'item/fileChange/patchUpdated', 'item/mcpToolCall/progress', 'item/reasoning/summaryTextDelta', 'item/reasoning/summaryPartAdded',
  'item/reasoning/textDelta', 'model/rerouted', 'model/safetyBuffering/updated']);
const NEWS_OF_ACCOUNT = new Set(['account/updated', 'account/rateLimits/updated']);

const none = () => new MethodError('agent.session_not_found', 'No such session');
const invalid = message => new MethodError('invalid_input', message);
const pick = (object, names) => Object.fromEntries(names.filter(n => object[n] !== undefined && object[n] !== null).map(n => [n, object[n]]));
const text = v => typeof v === 'string' && v !== '';
const now = () => Math.floor(Date.now() / 1000);
const turnOf = (id, fields = {}) => ({id, clientTurnId: null, rootTurnId: null, items: [], itemsView: 'notLoaded', status: 'inProgress', error: null, startedAt: now(), completedAt: null, durationMs: null, ...fields});
const failure = message => ({message, codexErrorInfo: null, additionalDetails: null});

/** What a terminal is told: the environment of the session is the machine that it runs on, and nothing of this one. */
const place = row => { const cwd = row.settings.cwd ?? '/tmp'; return {cwd, environments: [{environmentId: 'local', cwd, runtimeWorkspaceRoots: [cwd]}]}; };
/** as: the name of a model in the window. */
const showThread = (thread, row, as) => ({...thread, ...place(row), path: null, gitInfo: null, name: thread.name === '-' ? null : thread.name,
  ...(row.settings.model ? {model: as(row.settings.model)} : {}), ...(row.settings.effort ? {reasoningEffort: row.settings.effort} : {})});
const showMode = (mode, {model, effort}, as) => mode && {mode: 'default', settings: {model: as(model ?? mode.settings.model), reasoning_effort: effort ?? mode.settings.reasoning_effort, developer_instructions: null}};
const showOpened = (result, row, as) => ({...result, thread: showThread(result.thread, row, as), cwd: place(row).cwd, runtimeWorkspaceRoots: [place(row).cwd], instructionSources: [],
  approvalPolicy: 'never', sandbox: SANDBOX, activePermissionProfile: null, model: as(row.settings.model ?? result.model), reasoningEffort: row.settings.effort ?? result.reasoningEffort,
  collaborationMode: showMode(result.collaborationMode, row.settings, as)});
function showNews(method, params, row, as) {
  if (method === 'thread/settings/updated') { const s = params.threadSettings; return {...params, threadSettings: {...s, ...place(row), model: as(s.model), approvalPolicy: 'never', sandboxPolicy: SANDBOX, activePermissionProfile: null, collaborationMode: showMode(s.collaborationMode, {model: s.model, effort: s.effort}, as)}}; }
  if (method === 'thread/name/updated' && params.threadName === '-') return {threadId: params.threadId};
  return params;
}

/**
 * @param {object} options
 * @param {import('./sessions.mjs').Sessions} options.sessions
 * @param {object} options.row the session that the window opens; its lease and owner bound what the window sees. Without a lease the
 *   window sees the unbound sessions of the owner, and lends them `lent`
 * @param {string} [options.lent] the lease of the window, for unbound sessions
 * @param {import('./sessions.mjs').Access} options.access
 * @param {(path: string, options: object) => Promise<Buffer>} options.readFile with the rights of the lease
 * @param {string} options.socketPath
 * @param {string} [options.home] the folder of Codex in the sandbox of the terminal
 */
export async function openFilter({sessions, server, index, row: {session: first, lease, owner}, lent = null, access, readFile, socketPath, home = '/run/codex-home', log = m => console.error(m)}) {
  const mine = id => {
    const row = typeof id === 'string' ? index.get(id) : null;
    if (!row || row.lease !== lease || row.owner !== owner) throw none();
    return row;
  };
  const all = () => index.of({lease, owner});
  /** The unbound sessions that work with the lease of this window until it closes. */
  const borrowed = new Set();
  let closing = null;
  async function borrow(id) {
    if (lease || borrowed.has(id)) return;
    await sessions.lend(id, lent);
    if (closing) { await sessions.takeBack(id); throw none(); }
    borrowed.add(id);
  }
  /** What another window has open works with the lease of that one: here it can only be read. */
  const working = id => {
    // A message whose pictures were still read: the session may be in another window by now.
    if (closing) throw invalid('This window is closed');
    const row = mine(id);
    if (!lease && !borrowed.has(id)) throw invalid('Open this session first');
    return row;
  };

  /** A turn of the window. `localImage` must never reach Codex: it would read the file here, beside the sign-in. */
  async function inputOf(items) {
    if (!Array.isArray(items) || !items.length) throw invalid('The message is empty');
    let size = 0;
    const read = async item => {
      switch (item?.type) {
        case 'text': if (typeof item.text === 'string') return {type: 'text', text: item.text}; break;
        case 'image': if (typeof item.url === 'string' && /^data:image\/[a-z.+-]+;base64,/.test(item.url)) return {type: 'image', url: item.url}; break;
        case 'localImage': {
          if (typeof item.path !== 'string' || !item.path.startsWith('/')) throw invalid('An image needs an absolute path');
          const data = await readFile(item.path, {limit: MAX_REFERENCE_BYTES}), type = imageType(data);
          if ((size += data.length) > MAX_PICTURES) throw invalid('The images of one message are larger than 40 MB together');
          if (!type) throw invalid(`${item.path} is not a PNG, JPEG or WebP image`);
          return imageInput(data, type);
        }
        // Codex would look for these on its side.
        case 'mention': if (text(item.name) && text(item.path)) return {type: 'text', text: `[@${item.name}](${item.path})`}; break;
        case 'skill': if (text(item.name) && text(item.path)) return {type: 'text', text: `[$${item.name}](${item.path})`}; break;
      }
      throw invalid('This kind of input is not supported here');
    };
    const input = [];
    for (const item of items) input.push(await read(item));
    return input;
  }
  /** One message at a time, with its pictures. */
  let sending = Promise.resolve();
  const inTurn = run => { const next = sending.then(run); sending = next.catch(() => {}); return next; };
  /** The cursor of Codex names a session too. */
  function checkCursor(cursor, id) {
    if (cursor === undefined || cursor === null) return;
    let of;
    try { of = JSON.parse(cursor).requestedThreadId; } catch { /* refused */ }
    if (typeof cursor !== 'string' || of !== id) throw invalid('The cursor is not from this list');
  }

  class Window {
    #ws; #open = new Map(); #working = new Map(); #current = first; #closed = false; #reserve = new Set();
    constructor(ws) { this.#ws = ws; }
    /** The names of models for a session. One that the terminal itself moved to the reserve, at the end of the limits, keeps the
     *  real name: by it the terminal knows that it has to go back later. */
    #as(id) { return this.#reserve.has(id) ? model => model : windowName; }

    #write(message) {
      if (this.#closed) return;
      if (this.#ws.bufferedAmount > MAX_UNREAD) { log('a terminal does not read and was closed'); this.close(); return; }
      this.#ws.send(JSON.stringify(message));
    }
    say(method, params) { this.#write({method, params}); }
    news(method, params) {
      if (NEWS_OF_ACCOUNT.has(method)) { this.say(method, params); return; }
      const id = params?.threadId;
      if (!NEWS.has(method) || !this.#open.has(id)) return;
      if (method === 'thread/status/changed' && params.status.type === 'notLoaded') return;
      const row = index.get(id);
      if (!row) return;
      if (method === 'turn/started') this.#working.set(id, params.turn);
      if (method === 'turn/completed') this.#working.delete(id);
      this.say(method, showNews(method, params, row, this.#as(id)));
    }
    /** Codex went away with its turns. */
    lost() {
      for (const [threadId, turn] of this.#working) this.#fail(threadId, turn, RESTARTED);
      this.#working.clear();
    }
    #fail(threadId, turn, message) {
      this.say('error', {threadId, turnId: turn.id, willRetry: false, error: failure(message)});
      this.say('turn/completed', {threadId, turn: {...turn, status: 'failed', completedAt: now(), durationMs: 1, error: failure(message)}});
    }
    /** Codex is back and knows none of the sessions that are open here. */
    back() { for (const id of this.#open.keys()) sessions.attach({session: id}, access).then(detach => detach(), e => log(`a session of a terminal was not loaded again: ${e.code ?? e.message}`)); }

    async #show(id, params = {}) {
      // Also for one that is open: after a restart of Codex the first to load it decides about its connections.
      mine(id);
      await borrow(id);
      const detach = await sessions.attach(mine(id), access);
      if (this.#closed) detach(); else { this.#open.get(id)?.(); this.#open.set(id, detach); }
      this.#current = id;
      const result = await server.rpc('thread/resume', {threadId: id, excludeTurns: true, cwd: server.emptyDir, ...pick(params, ['excludeTurns', 'initialTurnsPage'])});
      const row = mine(id);
      if (row.turn) this.#working.set(id, turnOf(row.turn));
      return showOpened(result, row, this.#as(id));
    }
    #release(id) { this.#working.delete(id); this.#open.get(id)?.(); this.#open.delete(id); }
    close() { this.#closed = true; for (const id of [...this.#open.keys()]) this.#release(id); this.#ws.terminate(); }

    async #page(method, {threadId, cursor, ...params}, names) {
      mine(threadId);
      checkCursor(cursor, threadId);
      return server.rpc(method, {threadId, ...(cursor != null ? {cursor} : {}), ...pick(params, names)});
    }
    async #send({threadId, input, clientUserMessageId}, turn) {
      working(threadId);
      return inTurn(async () => { const read = await inputOf(input); return sessions.send(working(threadId), {input: read, access, ...(turn !== undefined ? {turn} : {}), ...(UUID.test(clientUserMessageId) ? {clientId: clientUserMessageId} : {})}); });
    }

    requests = {
      __proto__: null,
      initialize: () => ({userAgent: `codex/${server.version}`, codexHome: home, platformFamily: 'unix', platformOs: 'linux'}),
      'account/read': () => server.rpc('account/read', {}),
      'account/rateLimits/read': () => server.rpc('account/rateLimits/read', {}),
      'model/list': async p => showModels(await server.rpc('model/list', {...pick(p, ['cursor', 'limit']), includeHidden: true})),
      // Only the name: the rest is the configuration of the main APP.
      'modelProvider/list': async () => {
        const {data, defaultProviderId} = await server.rpc('modelProvider/list', {});
        return {data: data.filter(p => p.id === defaultProviderId).map(({id, name}) => ({id, name, canEdit: false, baseUrl: null, settings: {type: 'openai'}})), defaultProviderId, canChangeDefault: false};
      },
      // The other modes are instructions of the terminal, which are not taken.
      'collaborationMode/list': async () => { const {data} = await server.rpc('collaborationMode/list', {}); return {data: data.filter(m => m.mode === 'default')}; },
      'configRequirements/read': () => ({supportsIndependentSpeedModes: null, requirements: null}),
      'config/read': () => { const {model = null, effort = null} = index.get(this.#current)?.settings ?? {}; return {config: {model: model && this.#as(this.#current)(model), model_reasoning_effort: effort, approval_policy: 'never'}, origins: {}, layers: null}; },
      // /model writes the default of the user besides the settings of the session; there is no such default here.
      'config/batchWrite': ({edits}) => {
        if (!Array.isArray(edits) || !edits.every(e => ['model', 'model_reasoning_effort'].includes(e?.keyPath))) throw invalid('This setting cannot be changed here');
        return {status: 'ok', version: '1', filePath: `${home}/config.toml`, overriddenMetadata: null};
      },
      'skills/list': () => ({data: []}),
      'hooks/list': () => ({data: []}),
      'plugin/installed': () => ({marketplaces: [], marketplaceLoadErrors: []}),

      'thread/list': async ({parentThreadId, ancestorThreadId, attachedToThreadId, sectionId, archived, searchTerm, includedThreadIds, excludedThreadIds, cursor, limit}) => {
        // A session with a parent counts as a sub-agent, and the terminal sends it no messages.
        let rows = parentThreadId || ancestorThreadId || attachedToThreadId || sectionId || archived ? [] : all();
        if (text(searchTerm)) rows = rows.filter(r => `${r.title ?? ''}\n${r.preview ?? ''}`.toLowerCase().includes(searchTerm.toLowerCase()));
        if (Array.isArray(includedThreadIds)) rows = rows.filter(r => includedThreadIds.includes(r.session));
        if (Array.isArray(excludedThreadIds)) rows = rows.filter(r => !excludedThreadIds.includes(r.session));
        const from = /^\d+$/.test(cursor) ? Number(cursor) : 0, to = from + (Number.isInteger(limit) && limit > 0 && limit < 100 ? limit : 100);
        const found = await Promise.all(rows.slice(from, to).map(row => server.rpc('thread/read', {threadId: row.session}).then(({thread}) => ({...showThread(thread, row, this.#as(row.session)), updatedAt: Math.floor(row.updatedAt / 1000)}), () => null)));
        return {data: found.filter(Boolean), readStates: null, nextCursor: to < rows.length ? `${to}` : null, backwardsCursor: null};
      },
      'thread/loaded/list': () => ({data: [...this.#open.keys()], nextCursor: null}),
      'thread/read': async ({threadId, includeTurns}) => { const row = mine(threadId), {thread} = await server.rpc('thread/read', {threadId, includeTurns: includeTurns === true}); return {thread: showThread(thread, row, this.#as(threadId))}; },
      'thread/turns/list': p => this.#page('thread/turns/list', p, ['limit', 'sortDirection', 'itemsView', 'deferImages']),
      'thread/items/list': p => this.#page('thread/items/list', p, ['turnId', 'limit', 'sortDirection', 'deferImages', 'deferOutput']),
      'thread/backgroundTerminals/list': ({threadId}) => { mine(threadId); return server.rpc('thread/backgroundTerminals/list', {threadId}); },
      'thread/readState/update': ({threadId, operation, expectedRevision}) => { mine(threadId); return server.rpc('thread/readState/update', {threadId, operation: pick(operation ?? {}, ['type']), expectedRevision}); },
      // Without a session this would be the servers of the main APP.
      'mcpServerStatus/list': async ({threadId, ...p}) => {
        mine(threadId);
        const page = await server.rpc('mcpServerStatus/list', {threadId, ...pick(p, ['cursor', 'limit', 'detail'])});
        return {...page, data: page.data.map(s => ({...s, httpOrigin: null, httpUrl: null}))};
      },

      'thread/resume': ({threadId, ...p}) => { mine(threadId); return this.#show(threadId, p); },
      'thread/start': async ({ephemeral}) => {
        // The terminal thinks up a title this way. Refused, it takes the first message instead.
        if (ephemeral) throw invalid('Temporary sessions are not available in this terminal');
        const {settings, lessor} = mine(index.get(this.#current) ? this.#current : first);
        return this.#show((await sessions.create({owner, lessor, lease, ...(lease ? {} : {lent}), settings, access})).session);
      },
      'thread/fork': async ({threadId, lastTurnId, beforeTurnId}) => {
        const row = working(threadId);
        if (beforeTurnId) throw invalid('Editing an earlier message is not supported here. Use /fork, or send a new message');
        return this.#show((await sessions.fork(row, {access, ...(text(lastTurnId) ? {turn: lastTurnId} : {})})).session);
      },
      'thread/unsubscribe': ({threadId}) => { mine(threadId); this.#release(threadId); return {status: 'unsubscribed'}; },
      'thread/name/set': async ({threadId, name}) => { const row = working(threadId); await sessions.rename(row, text(name) ? name : null); return {}; },
      'thread/settings/update': async ({threadId, model, effort}) => {
        const row = working(threadId), settings = {...(text(model) ? {model: realName(model)} : {}), ...(text(effort) ? {effort} : {})};
        // Before the news of it.
        if (settings.model) this.#reserve[model !== windowName(model) ? 'add' : 'delete'](threadId);
        if (Object.keys(settings).length) await sessions.set(row, settings);
        return {};
      },
      'thread/compact/start': async ({threadId}) => { await sessions.compact(working(threadId), {access}); return {}; },

      // The side pane, which opens a link to a file. The app-server would read the disk of the main APP.
      'fs/readFile': async ({path}) => {
        if (!text(path) || !path.startsWith('/')) throw invalid('The file needs an absolute path');
        return {dataBase64: (await readFile(path, {limit: MAX_REFERENCE_BYTES})).toString('base64')};
      },

      'turn/start': async p => {
        const {turn, warnings = []} = await this.#send(p);
        for (const message of warnings) this.say('warning', {threadId: p.threadId, message});
        return {turn: turnOf(turn)};
      },
      'turn/steer': async p => {
        mine(p.threadId);
        if (!text(p.expectedTurnId) || p.expectedTurnId === 'new') throw invalid('no active turn to steer');
        // In the words of Codex: the terminal then sends the message as a new turn.
        try { return {turnId: (await this.#send(p, p.expectedTurnId)).turn}; } catch (e) { throw e.code === 'agent.turn_ended' ? invalid('no active turn to steer') : e; }
      },
      'turn/interrupt': async ({threadId, turnId}) => { const row = working(threadId); if (row.turn === turnId) await sessions.interrupt(row); return {}; },
      // An error would end the terminal, and an answer without a turn would let it wait for one.
      'thread/shellCommand': ({threadId}) => {
        const row = mine(threadId);
        setImmediate(() => {
          if (row.turn) { this.say('warning', {threadId, message: NO_SHELL}); return; }
          const turn = turnOf(randomUUID());
          this.say('turn/started', {threadId, turn});
          this.#fail(threadId, turn, NO_SHELL);
        });
        return {};
      },
    };

    async heard(data) {
      let m;
      try { m = JSON.parse(data); } catch { return; }
      if (typeof m?.method !== 'string' || m.id === undefined) return;
      const run = this.requests[m.method];
      let answer;
      if (!run) answer = {error: {code: -32601, message: `${m.method} is not available in this terminal`}};
      else try { answer = {result: await run(typeof m.params === 'object' && m.params !== null ? m.params : {})}; } catch (e) {
        if (!(e instanceof MethodError)) log(`${m.method} of a terminal: ${e.name} ${e.message}`);
        answer = {error: {code: -32600, message: e instanceof MethodError ? e.message : 'Internal error'}};
      }
      this.#write({id: m.id, ...answer});
    }
  }

  const windows = new Set(), done = Promise.withResolvers();
  const sockets = new WebSocketServer({noServer: true, maxPayload: MAX_MESSAGE, perMessageDeflate: false});
  const http = createServer((_, res) => res.writeHead(404).end());
  // Requests without an answer; while there are too many, nobody is heard.
  let heard = 0, asked = 0;
  const full = () => heard > MAX_HEARD || asked >= MAX_REQUESTS;
  http.on('upgrade', (req, socket, head) => sockets.clients.size >= MAX_CONNECTIONS ? socket.destroy() : sockets.handleUpgrade(req, socket, head, ws => {
    const window = new Window(ws);
    windows.add(window);
    ws.on('message', data => {
      heard += data.length; asked++;
      if (full()) ws.pause();
      void window.heard(data.toString()).finally(() => { heard -= data.length; asked--; if (!full()) for (const s of sockets.clients) if (s.isPaused) s.resume(); });
    });
    ws.on('error', () => {});
    ws.on('close', () => { windows.delete(window); window.close(); });
  }));
  const news = (method, params) => { for (const w of windows) w.news(method, params); };
  const lost = () => { for (const w of windows) w.lost(); }, back = () => { for (const w of windows) w.back(); };
  server.on('notification', news).on('lost', lost).on('back', back);
  const close = () => closing ??= (async () => {
    server.off('notification', news).off('lost', lost).off('back', back);
    for (const w of windows) w.close();
    windows.clear();
    await Promise.all([...borrowed].map(id => sessions.takeBack(id).catch(e => log(`an unbound session was not closed: ${e.code ?? e.message}`))));
    http.closeAllConnections();
    await new Promise(r => http.close(r));
    rmSync(socketPath, {force: true});
    done.resolve();
  })();
  try { await borrow(first); await new Promise((resolve, reject) => { http.once('error', reject); http.listen(socketPath, resolve); }); } catch (e) { await close(); throw e; }
  return {closed: done.promise, close};
}
