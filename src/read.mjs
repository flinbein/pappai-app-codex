// What can be read of a session. Nothing here loads it: no process starts and the answer takes milliseconds.
import { statSync } from 'node:fs';
import { MethodError } from '@flinbein/pappai-agent-kit/runtime';
import { readHistory } from './history.mjs';

export const RESTARTED = 'the app restarted';

/** The message inside an error of the provider, which is often JSON in a string. */
/** What the provider answered, where Codex tells it. */
export const httpStatus = error => Object.values(typeof error?.codexErrorInfo === 'object' && error.codexErrorInfo || {}).find(v => v?.httpStatusCode)?.httpStatusCode ?? Number(/^unexpected status (\d{3})\b/.exec(error?.message)?.[1] ?? 0);
export function errorText(error) {
  let text = error?.message ?? 'Unknown error';
  try { text = JSON.parse(text).error.message ?? text; } catch { /* a plain text */ }
  const status = httpStatus(error);
  if (status === 402) return `The balance at the provider is used up. ${text}`;
  // Codex asks for nothing else there.
  if (status === 404) return `The provider has no such model, or no Responses API at this address. ${text}`;
  return text;
}

export function createReads({server, index, running = () => [], usage: used = () => null}) {
  const summary = row => ({
    session: row.session, title: row.title, ...(row.preview !== null ? {preview: row.preview} : {}), createdAt: row.createdAt, updatedAt: row.updatedAt,
    turn: row.turn ? {id: row.turn, state: 'working'} : row.state.lastTurn ? {id: row.state.lastTurn, state: 'ended'} : null,
  });
  const size = row => { try { return statSync(row.state.path).size; } catch { return 0; } };

  const describe = (row, turn) => {
    const base = {startedAt: turn.startedAt && turn.startedAt * 1000};
    if (row.turn === turn.id) return {state: 'working', ...base};
    const ended = {state: 'ended', ...base, ...(turn.completedAt ? {endedAt: turn.completedAt * 1000} : {})};
    if (index.wasCut(row.session, turn.id)) return {...ended, status: 'failed', error: RESTARTED};
    if (turn.status === 'failed') return {...ended, status: 'failed', error: errorText(turn.error)};
    return {...ended, status: turn.status === 'completed' ? 'completed' : 'interrupted'};
  };
  /** The turns with these IDs; the newest are found first. */
  async function turns(row, ids) {
    const wanted = new Set(ids), found = {};
    for (let cursor = null; wanted.size; ) {
      const page = await server.rpc('thread/turns/list', {threadId: row.session, limit: 100, itemsView: 'notLoaded', ...(cursor ? {cursor} : {})});
      for (const turn of page.data) if (wanted.delete(turn.id)) found[turn.id] = describe(row, turn);
      if (!(cursor = page.nextCursor)) break;
    }
    return found;
  }
  /** The answer of a turn: its last final message, or the last message of a model without phases. */
  async function output(session, turn) {
    for (let cursor = null; ; ) {
      const page = await server.rpc('thread/items/list', {threadId: session, turnId: turn, limit: 20, sortDirection: 'desc', deferImages: true, ...(cursor ? {cursor} : {})});
      const answer = page.data.find(({item}) => item.type === 'agentMessage' && (item.phase == null || item.phase === 'final_answer'));
      if (answer) return answer.item.text;
      if (!(cursor = page.nextCursor)) return undefined;
    }
  }

  return {
    size, output,
    /** leases: for the list of a terminal, which says with what a session works. */
    list({leases = false, ...page}) {
      const {rows, cursor} = index.list(page);
      return {sessions: rows.map(r => ({...summary(r), ...(leases ? {lease: r.lease, cwd: r.settings.cwd ?? null} : {})})), ...(cursor ? {cursor} : {})};
    },
    get(row) {
      const {mcp = [], forkedFrom} = row.state, usage = used(row.session) ?? row.state.usage;
      return {...summary(row), settings: row.settings, ...(row.state.usedModel ? {usedModel: row.state.usedModel} : {}), ...(forkedFrom ? {forkedFrom} : {}), lease: row.lease, ...(usage ? {usage} : {}), size: size(row), mcp};
    },
    async history(row, page) {
      const {items, before, after} = await readHistory(server, row.session, page, running(row.session));
      return {items, turns: await turns(row, items.map(i => i.turn)), before, after};
    },
    async turn(row, turn) {
      const {[turn]: found} = await turns(row, [turn]);
      if (!found) throw new MethodError('agent.turn_not_found', 'No such turn in this session');
      const text = found.status === 'completed' ? await output(row.session, turn) : undefined;
      const model = row.state.models?.[turn];
      return {turn, ...found, ...(text !== undefined ? {output: text} : {}), ...(model ? {model} : {})};
    },
  };
}
