// The history of a session as its users see it: messages and actions, no reasoning, no output of tools. Codex appends an
// item when it is complete, so a cursor behind the last one misses nothing that comes later.
import { MethodError } from '@flinbein/pappai-agent-kit/runtime';

// An answer of the APP must fit into one line of the protocol, 16 MiB, whatever its escaping does to the size.
const PAGE_BYTES = 2 ** 21;
const CHANGES = {add: 'added', delete: 'deleted', update: 'modified'};
const ACTIONS = {contextCompaction: 'compact'};
const TOOLS = {
  commandExecution: () => ({name: 'exec_command'}),
  fileChange: item => ({name: 'apply_patch', files: item.changes.map(c => ({path: c.path, change: CHANGES[c.kind.type] ?? 'modified'}))}),
  mcpToolCall: item => ({name: `${item.server}.${item.tool}`}),
  dynamicToolCall: item => ({name: item.tool}),
  webSearch: () => ({name: 'web_search'}),
  imageView: () => ({name: 'view_image'}),
};

/** One entry of thread/items/list for the users, or null when it is not for them. */
export function toItem({turnId, item}) {
  const time = item.completedAtMs ?? item.startedAtMs;
  const status = item.status === 'inProgress' || item.status === 'completed' || item.status === undefined ? item.status ?? 'completed' : 'failed';
  const base = {id: item.id, turn: turnId, ...(time != null ? {time} : {}), status};
  if (item.type === 'userMessage') return {...base, kind: 'message', role: 'user', text: item.content.filter(c => c.type === 'text').map(c => c.text).join('\n')};
  // A model that does not tell the phase gives its answer in every message.
  if (item.type === 'agentMessage') return {...base, kind: 'message', role: 'assistant', text: item.text, ...(item.phase == null || item.phase === 'final_answer' ? {final: true} : {})};
  if (TOOLS[item.type]) return {...base, kind: 'tool', ...TOOLS[item.type](item)};
  return ACTIONS[item.type] ? {...base, kind: 'action', name: ACTIONS[item.type]} : null;
}

function shorten(item, bytes) {
  if (item.text === undefined || Buffer.byteLength(item.text) <= bytes) return item;
  return {...item, text: new TextDecoder().decode(Buffer.from(item.text).subarray(0, bytes), {stream: true}), truncated: true};
}

// A cursor is a place beside an item: [session, cursor of Codex that stands on the item, ID of the item, whether the place is
// behind it]; for the start [session, null]. Codex's own cursor for the next page would skip that item in the other direction.
const encode = (...cursor) => Buffer.from(JSON.stringify(cursor)).toString('base64url');
const invalid = () => new MethodError('agent.invalid_cursor', 'The cursor is not from the history of this session');
function decode(session, text) {
  let cursor;
  try { cursor = JSON.parse(Buffer.from(text, 'base64url').toString()); } catch { /* refused below */ }
  if (!Array.isArray(cursor) || cursor[0] !== session || !(cursor[1] === null || typeof cursor[1] === 'string')) throw invalid();
  return {at: cursor[1], id: cursor[2], behind: cursor[3]};
}

/**
 * @param {{rpc: Function}} server
 * @param {{from?: string, direction?: 'forward' | 'backward', limit?: number}} page
 * @param {{turnId: string, item: object}[]} running  actions that have not ended: they follow the last page
 * @returns {Promise<{items: object[], before: string | null, after: string}>}
 */
export async function readHistory(server, session, {from = 'end', direction = from === 'end' ? 'backward' : 'forward', limit = 50}, running = []) {
  const forward = direction === 'forward', sortDirection = forward ? 'asc' : 'desc';
  const list = params => server.rpc('thread/items/list', {threadId: session, deferImages: true, ...params}).catch(e => {
    if (/invalid cursor/i.test(e.message)) throw invalid();
    throw e;
  });
  /** The place on this side or behind the first item of a page. */
  const beside = (page, behind) => page.data.length ? encode(session, page.backwardsCursor, page.data[0].item.id, behind) : null;
  const beginning = encode(session, null), now = running.map(toItem).filter(Boolean);
  const newest = () => list({limit: 1, sortDirection: 'desc'});

  if (from === 'end' && forward) { const place = beside(await newest(), true); return {items: now, before: place, after: place ?? beginning}; }
  const position = from === 'start' || from === 'end' ? {at: null} : decode(session, from);
  if (!forward && from !== 'end' && position.at === null) return {items: [], before: null, after: beginning};

  const items = [];
  let {at} = position, skip = forward === position.behind ? position.id : null, near = null, lastId = position.id, next;
  do {
    const page = await list({limit: limit - items.length + (skip ? 1 : 0), sortDirection, ...(at ? {cursor: at} : {})});
    near ??= skip ? from : beside(page, !forward);
    lastId = page.data.at(-1)?.item.id ?? lastId;
    items.push(...page.data.filter(e => e.item.id !== skip).map(toItem).filter(Boolean));
    skip = null;
    at = next = page.nextCursor;
  } while (next && items.length < limit);

  const bytes = Math.floor(PAGE_BYTES / limit);
  const answer = (shown, before, after) => ({items: shown.map(i => shorten(i, bytes)), before, after});
  const far = next ? beside(await list({limit: 1, sortDirection, cursor: next}), !forward) : null;
  if (!forward) return answer(items.reverse().concat(from === 'end' ? now : []), far, near ?? beginning);
  const before = near ?? (from === 'start' ? null : from);
  if (far) return answer(items, before, far);
  const last = await newest();
  // Something came between the two requests: the page is read again, with it.
  if (last.data.length && last.data[0].item.id !== lastId) return readHistory(server, session, {from, direction, limit}, running);
  return answer(items.concat(now), before, beside(last, true) ?? beginning);
}
