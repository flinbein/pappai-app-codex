// Sessions on their way to another APP. Codex keeps in the file of a session also its instructions and environment, and
// would go on with them, so nothing but the conversation leaves it, and nothing else is taken in. The items that the model
// sees and those that people see are different lines; both travel.
import { randomBytes } from 'node:crypto';
import { createReadStream, readdirSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { HISTORY, asHistory, fileLines } from '@flinbein/pappai-agent-kit/transfer';

export const NO_RESULT = '[no result]';
const PICTURE = '[image]', NEWLINE = 10;
/** Of a thread: like those of Codex, which begin with the time. */
export const newId = () => { const t = Date.now().toString(16).padStart(12, '0'), r = randomBytes(10); r[0] = r[0] & 0x0f | 0x70; r[2] = r[2] & 0x3f | 0x80; const h = r.toString('hex'); return `${t.slice(0, 8)}-${t.slice(8)}-${h.slice(0, 4)}-${h.slice(4, 8)}-${h.slice(8)}`; };
/** The reasoning and the compactions of one provider mean nothing to another. */
export const fullFormat = provider => `codex/${provider ? provider.baseUrl.replace(/^\w+:\/\//, '').replace(/\/+$/, '') : 'openai'}`;

// ---- What belongs to the conversation

const EVENTS = new Set(['task_started', 'task_complete', 'turn_aborted', 'item_completed', 'thread_rolled_back', 'error']);
const ITEM = /^(message|reasoning|compaction|context_compaction|local_shell_call|(function|custom_tool|local_shell|web_search|tool_search|image_generation|mcp_tool)_(call|call_output|output))$/;
/** Messages that Codex itself puts between those of the user. */
const SERVICE = /^\s*(<(environment_context|user_instructions|permissions instructions|skills?_instructions|INSTRUCTIONS)>|# AGENTS\.md instructions)/;
const textOf = content => typeof content === 'string' ? content : (Array.isArray(content) ? content : []).map(c => typeof c?.text === 'string' ? c.text : /image/i.test(c?.type ?? '') ? PICTURE : '').filter(Boolean).join('\n');
const isItem = p => !!p && ITEM.test(p.type) && (p.type !== 'message' || p.role === 'assistant' || p.role === 'user' && !SERVICE.test(textOf(p.content)));
const isEncrypted = p => /^(context_)?compaction$/.test(p.type) && !!p.encrypted_content;

/** The line without what belongs only to its session, or null. */
function kept({timestamp, type, payload}) {
  if (!payload || typeof payload !== 'object') return null;
  if (type === 'response_item') return isItem(payload) ? {timestamp, type, payload} : null;
  if (type === 'compacted') return {timestamp, type, payload: {message: String(payload.message ?? ''), replacement_history: (Array.isArray(payload.replacement_history) ? payload.replacement_history : []).filter(isItem)}};
  if (type !== 'event_msg' || !EVENTS.has(payload.type)) return null;
  const {thread_id: _, ...rest} = payload;
  return {timestamp, type, payload: rest};
}

// ---- The files

async function* linesOf(path, size) {
  let parts = [];
  for await (const chunk of createReadStream(path, {start: 0, end: size - 1})) {
    let from = 0;
    for (let to; (to = chunk.indexOf(NEWLINE, from)) !== -1; from = to + 1) { yield JSON.parse(Buffer.concat([...parts, chunk.subarray(from, to)])); parts = []; }
    if (from < chunk.length) parts.push(chunk.subarray(from));
  }
  // What is left is a line that is being written.
}
/** The file of a thread somewhere below the folder of the sessions. */
const fileOf = (root, thread) => { const name = readdirSync(root, {recursive: true}).find(f => f.endsWith(`${thread}.jsonl`)); return name && join(root, name); };
const rootOf = path => dirname(dirname(dirname(dirname(path))));

/** The files of a session as they are now, the oldest first. A copy has only what is its own and the place in its source. */
async function filesOf(path) {
  const files = [];
  for (let next = path, until = Infinity; next; ) {
    const {size} = await stat(next);
    if (!size) break;
    files.unshift({path: next, size, until});
    const {value: first} = await linesOf(next, size).next(), {forked_from_id: from, forked_from_ordinal_exclusive: before} = first?.payload ?? {};
    if (typeof from !== 'string' || !Number.isSafeInteger(before)) break;
    next = fileOf(rootOf(path), from);
    if (!next) throw new Error(`the source of a copy is missing: ${from}`);
    until = Math.min(until, before);
  }
  return files;
}
async function* rows(files) { for (const {path, size, until} of files) for await (const row of linesOf(path, size)) { if (row.ordinal >= until) break; yield row; } }

/** The turns that somebody took back. Codex 0.180 does it with thread/revert, which goes on in another file: the terminal may offer it only when state.path follows. */
async function takenBack(files) {
  const turns = [], gone = new Set();
  for await (const {type, payload} of rows(files)) {
    if (type !== 'event_msg') continue;
    if (payload.type === 'task_started') turns.push(payload.turn_id);
    if (payload.type === 'thread_rolled_back') for (let n = payload.num_turns; n > 0 && turns.length; n--) gone.add(turns.pop());
  }
  return gone;
}

async function* full(files) { for await (const row of rows(files)) { const line = kept(row); if (line) yield {line}; } }

const nameOf = p => p.type === 'local_shell_call' ? 'shell' : p.namespace ? `${p.namespace}.${p.name}` : p.name ?? p.type.replace(/_call$/, '');
const asText = v => typeof v === 'string' ? v : JSON.stringify(v);
const inputOf = p => asText(p.arguments ?? p.input ?? p.action ?? {});
const outputOf = p => p.tools ? asText(p.tools) : textOf(p.output?.content ?? p.output) || (typeof p.output === 'object' && !Array.isArray(p.output) ? JSON.stringify(p.output) : '');

/** seen(kind): what the session holds, for describe(). */
async function* history(files, seen = () => {}) {
  const gone = await takenBack(files), calls = new Map();
  let start = 0, n = 0;
  for await (const {type} of rows(files)) { if (type === 'compacted') start = n; n++; }
  n = -1;
  let turn = null, time = null;
  const left = function* () { for (const p of calls.values()) yield {type: 'tool', name: nameOf(p), input: inputOf(p), output: NO_RESULT}; calls.clear(); };
  const begun = function* () { if (time !== null) { yield {type: 'turn', time}; time = null; } };
  for await (const {timestamp, type, payload: p} of rows(files)) {
    if (++n < start) continue;
    if (type === 'compacted') {
      const items = (p.replacement_history ?? []).filter(isItem);
      if (items.some(isEncrypted)) seen('encrypted');
      const text = items.map(i => textOf(i.content)).filter(Boolean).join('\n\n') || p.message;
      if (text) yield {type: 'summary', text};
      continue;
    }
    if (type === 'event_msg' && p.type === 'task_started') { yield* left(); turn = p.turn_id; time = Date.parse(timestamp) || Date.now(); continue; }
    if (type !== 'response_item' || !isItem(p) || gone.has(turn)) continue;
    if (p.type === 'message') {
      const text = textOf(p.content);
      if (text) { yield* begun(); yield {type: p.role, text}; }
    } else if (/_output$/.test(p.type)) {
      const call = calls.get(p.call_id);
      if (call) { calls.delete(p.call_id); yield* begun(); yield {type: 'tool', name: nameOf(call), input: inputOf(call), output: outputOf(p)}; }
    } else if (/_call$/.test(p.type) && p.call_id) calls.set(p.call_id, p);
  }
  yield* begun();
  yield* left();
}

// ---- Lines of a new file

/** Counts the lines and tells what the index has to know. */
async function* numbered(lines, meta, found) {
  let ordinal = 0;
  yield {...meta, ordinal: ordinal++};
  for await (const line of lines) {
    const {type, payload: p} = line;
    if (type === 'event_msg' && p.type === 'task_started') found.lastTurn = p.turn_id;
    if (found.preview === null && type === 'response_item' && p.type === 'message' && p.role === 'user') found.preview = textOf(p.content);
    yield {...line, ordinal: ordinal++};
  }
}
const isTurn = v => typeof v === 'string' && /^[\w-]{1,64}$/.test(v);

export async function* fromFull(lines, {session}) {
  let turn = null;
  for await (const {line} of lines) {
    const row = line && typeof line === 'object' ? kept(line) : null;
    if (!row) continue;
    const {payload: p} = row;
    if (row.type === 'event_msg') {
      if (p.type === 'task_started') { if (!isTurn(p.turn_id)) continue; turn = p.turn_id; }
      if (p.turn_id !== undefined && !isTurn(p.turn_id)) continue;
      if (p.type === 'item_completed') p.thread_id = session;
    }
    yield {...row, timestamp: Number.isNaN(Date.parse(row.timestamp)) ? new Date().toISOString() : row.timestamp};
  }
}

export async function* fromHistory(lines, {session}) {
  let time = Date.now(), turn = null, started = 0, last = null, waiting = null;
  const row = (type, payload) => ({timestamp: new Date(time).toISOString(), type, payload}), event = payload => row('event_msg', payload);
  const shown = item => event({type: 'item_completed', thread_id: session, turn_id: turn, item, started_at_ms: time, completed_at_ms: time});
  const seconds = () => Math.floor(time / 1000);
  const said = (role, text) => row('response_item', {type: 'message', role, content: [{type: role === 'user' ? 'input_text' : 'output_text', text}]});
  function* begin() {
    if (turn) return;
    turn = newId(); started = seconds(); last = null;
    yield event({type: 'task_started', turn_id: turn, root_turn_id: turn, started_at: started, model_context_window: null, collaboration_mode_kind: 'default'});
  }
  // Whether a text is the answer of its turn shows only in what follows.
  function* spoken(final) {
    if (waiting === null) return;
    const text = waiting;
    waiting = null; last = text;
    yield said('assistant', text);
    yield shown({type: 'AgentMessage', id: newId(), content: [{type: 'Text', text}], phase: final ? 'final_answer' : 'commentary'});
  }
  function* end() {
    yield* spoken(true);
    if (turn) yield event({type: 'task_complete', turn_id: turn, root_turn_id: turn, last_agent_message: last, started_at: started, completed_at: seconds(), duration_ms: 0});
    turn = null;
  }
  for await (const given of lines) {
    const line = asHistory(given);
    if (line.type === 'turn') { yield* end(); time = Math.max(0, Math.min(line.time, 8e15)); continue; }
    yield* spoken(false);
    if (line.type === 'summary') {
      yield* end(); yield* begin();
      yield row('compacted', {message: line.text, replacement_history: [{type: 'message', role: 'user', content: [{type: 'input_text', text: line.text}]}]});
      yield shown({type: 'ContextCompaction', id: newId()});
      yield* end();
    } else if (line.type === 'tool') {
      const id = `call_${newId().replaceAll('-', '')}`, name = line.name.replace(/[^\w-]/g, '_').slice(0, 64) || 'tool';
      let input;
      try { input = JSON.parse(line.input); } catch { /* a program or a patch */ }
      if (!input || typeof input !== 'object' || Array.isArray(input)) input = {input: line.input};
      yield* begin();
      yield row('response_item', {type: 'function_call', name, arguments: JSON.stringify(input), call_id: id});
      yield row('response_item', {type: 'function_call_output', call_id: id, output: line.output});
      yield shown({type: 'DynamicToolCall', id, tool: line.name, arguments: input, status: line.failed ? 'failed' : 'completed', content_items: [{type: 'inputText', text: line.output}], success: !line.failed, duration: {secs: 0, nanos: 0}});
    } else if (line.text) {
      yield* begin();
      if (line.type === 'assistant') { waiting = line.text; continue; }
      yield said('user', line.text);
      yield shown({type: 'UserMessage', id: newId(), content: [{type: 'text', text: line.text, text_elements: []}]});
    }
  }
  yield* end();
}

/**
 * The lines of a file for a new session, as text.
 * @param {{session: string, path: string}} made a thread of this APP without turns: Codex begins the file as it wants it
 * @param {{format: string}} head @param {{preview: string | null, lastTurn?: string}} found gets what the index has to know @param {number} limit of the file in bytes
 */
export async function* fileFrom(made, session, head, lines, found, limit = Infinity) {
  const {size} = await stat(made.path), {value: meta} = await linesOf(made.path, size).next();
  const {ordinal: _, ...first} = meta, own = {...first, payload: {...first.payload, id: session, session_id: session}};
  yield* fileLines(numbered((head.format === HISTORY ? fromHistory : fromFull)(lines, {session}), own, found), limit);
}
export const pathFor = (made, session) => join(dirname(made.path), basename(made.path).replace(made.session, session));

/** What createAgent asks for exports. @param {{provider?(): {baseUrl: string} | undefined, usage(row: object): object | null}} options */
export function createTransfer({provider, usage}) {
  const own = () => fullFormat(provider?.()), files = async ({state}) => { try { return await filesOf(state.path); } catch (e) { if (e.code === 'ENOENT') return []; throw e; } };
  return {
    formats: () => ({gives: [own(), HISTORY], takes: [own(), HISTORY]}),
    async describe(row) {
      const all = {turns: 0, messages: 0, actions: 0, bytes: 0}, told = {messages: 0, actions: 0, bytes: 0}, found = await files(row), {tokens, window} = usage(row) ?? {};
      let encrypted = false, pictures = false;
      for await (const line of full(found)) {
        const {type, payload: p} = line.line;
        all.bytes += Buffer.byteLength(JSON.stringify(line)) + 1;
        if (type !== 'event_msg') continue;
        if (p.type === 'task_started') all.turns++;
        else if (p.type === 'item_completed') { if (/^(User|Agent)Message$/.test(p.item?.type)) all.messages++; else if (!/^(Reasoning|ContextCompaction)$/.test(p.item?.type)) all.actions++; }
      }
      for await (const line of history(found, () => { encrypted = true; })) {
        told.bytes += Buffer.byteLength(JSON.stringify(line)) + 1;
        if (line.type === 'tool') told.actions++; else if (line.type !== 'turn') told.messages++;
        pictures ||= line.type !== 'turn' && (line.text ?? line.output).includes(PICTURE);
      }
      const {turns, bytes, ...counts} = all;
      return {turns, ...(tokens ? {tokens} : {}), ...(window ? {window} : {}), formats: [{format: own(), bytes, ...counts, loses: ['instructions']},
        // Only OpenAI can read its own summary.
        ...(encrypted ? [] : [{format: HISTORY, ...told, loses: ['instructions', 'reasoning', ...(pictures ? ['images'] : [])]}])]};
    },
    async read(row, format) { const found = await files(row); return format === HISTORY ? history(found) : full(found); },
  };
}
