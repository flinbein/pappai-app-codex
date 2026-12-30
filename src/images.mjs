// Images. Codex has a generator, but only the model can start it, and its picture stays in the session. So every image has
// a hidden session of its own: its model runs a fixed script that takes the prompt from here and brings the picture back
// here. The model sees neither. It gets the prompt out only by changing the script, so the prompt waits for the script.
// The references are images of its message: the generator reads files only in an environment, and there must be none here.
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { Gate } from '@flinbein/pappai-agent-kit/accounts';
import { MethodError } from '@flinbein/pappai-agent-kit/runtime';

export const MAX_REFERENCES = 5, MAX_REFERENCE_BYTES = 20 * 1024 * 1024;
const LIMIT_MS = 5 * 60_000, END_MS = 5000;

const SCRIPT = `// @exec: {"yield_time_ms": 280000, "max_output_tokens": 200}
const p = await tools.image_getParams({});
const args = p?.structuredContent ?? p;
const r = await tools.image_getResult({ result: await tools.image_gen__imagegen(args) });
text(JSON.stringify(r?.structuredContent ?? r));`;
const ASK = `Run exactly this script with the exec tool, unchanged, then reply with its output only.\n\`\`\`js\n${SCRIPT}\n\`\`\``;
const tool = (name, description, input, output) => ({type: 'function', name, description, inputSchema: {type: 'object', properties: input}, outputSchema: {type: 'object', properties: output}});
const TOOLS = [
  tool('image_getParams', 'Returns the parameters of the image.', {}, {prompt: {type: 'string'}, transparent_background: {type: 'boolean'}, num_last_images_to_include: {type: 'integer'}}),
  tool('image_getResult', 'Takes the image.', {result: {}}, {ok: {type: 'boolean'}}),
];

const MIME = {png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp'};
/** An image for a message, of a type that imageType() gave. */
export const imageInput = (data, type) => ({type: 'image', url: `data:${MIME[type]};base64,${data.toString('base64')}`});

/** The file extension of an image by its first bytes. */
export function imageType(data) {
  if (data.subarray(0, 8).toString('hex') === '89504e470d0a1a0a') return 'png';
  if (data.subarray(0, 3).toString('hex') === 'ffd8ff') return 'jpg';
  if (data.subarray(0, 4).toString('latin1') === 'RIFF' && data.subarray(8, 12).toString('latin1') === 'WEBP') return 'webp';
  return null;
}

/** When a used up subscription works again: the last of its windows that are full. */
export function resetsAt(limits) {
  const full = [limits?.primary, limits?.secondary].filter(w => w && w.usedPercent >= 100 && w.resetsAt).map(w => w.resetsAt);
  return full.length ? new Date(Math.max(...full) * 1000).toISOString() : undefined;
}
const unavailable = message => new MethodError('imagegen_unavailable', message);
export const cancelled = () => new MethodError('pappai.cancelled', 'The call was cancelled');

/** A PNG with its size. */
export function measured(data) {
  if (imageType(data) !== 'png' || data.length < 24) throw new MethodError('agent.turn_failed', 'The generator gave no PNG image');
  return {data, width: data.readUInt32BE(16), height: data.readUInt32BE(20), bytes: data.length};
}

export class Images {
  #server; #generated; #slot; #gate; #log; #jobs = new Map(); #running = new Set();

  /** slot: takes one of the turns of the account or throws agent.busy; it returns the function that gives it back. */
  constructor({server, home, slot, gate = new Gate(), log = m => console.error(m)}) {
    this.#server = server; this.#slot = slot; this.#gate = gate; this.#log = log;
    // Codex keeps a copy of every image, also of a session that it does not write down.
    this.#generated = join(home, 'codex', 'generated_images');
    // `images` held the references in 0.1.4 and before.
    for (const dir of [join(home, 'images'), this.#generated]) rmSync(dir, {recursive: true, force: true});
    server.handlers.set('item/tool/call', p => this.#call(p));
    const on = (method, handle) => server.on(method, p => { const job = this.#jobs.get(p.threadId); if (job) handle(job, p); });
    on('rawResponseItem/completed', (job, {item}) => this.#item(job, item));
    on('turn/completed', (job, {turn}) => { job.ended.resolve(); void this.#end(job, turn); });
    server.on('lost', () => { for (const job of this.#jobs.values()) { job.ended.resolve(); job.done.reject(new MethodError('agent.provider_restarted', 'Codex restarted; try again')); } });
  }

  #item(job, item) {
    if (item.type === 'custom_tool_call' && item.name === 'exec') {
      if (item.input.trim() === SCRIPT) job.verified = true; else job.done.reject(unavailable('Codex did not run the image script as it is'));
    } else if (item.type === 'custom_tool_call_output') job.output = (Array.isArray(item.output) ? item.output.map(o => o.text ?? '').join('') : String(item.output ?? '')).replace(/^Script \w+\nWall time .*\nOutput:\n/, '').trim();
  }
  #call({threadId, tool, arguments: args}) {
    const job = this.#jobs.get(threadId);
    if (!job?.verified) throw new Error('Not available');
    if (tool === 'image_getParams') return {success: true, structuredContent: job.params};
    if (tool !== 'image_getResult') throw new Error('No such tool');
    const {result} = args, image = result?.structuredContent ?? result;
    const [, base64] = /^data:image\/png;base64,([A-Za-z0-9+/=]+)$/.exec(image?.image_url) ?? [];
    if (base64) job.done.resolve(Buffer.from(base64, 'base64'));
    // The generator may refuse with an answer instead of an error; the end of the turn tells the caller.
    else job.refusal = typeof result === 'string' ? result : Array.isArray(result?.content) ? result.content.map(c => c.text ?? '').join('').trim() : '';
    return {success: true, structuredContent: {ok: Boolean(base64)}};
  }
  /** The turn ended by itself; when the image is here already, nothing of this counts. */
  async #end(job, {error}) {
    const said = error?.message ?? (job.refusal || job.output) ?? '';
    if (error?.codexErrorInfo === 'usageLimitExceeded' || /usage limit/i.test(said)) {
      const limits = await this.#server.rpc('account/rateLimits/read').catch(() => null), at = resetsAt(limits?.rateLimits);
      job.done.reject(new MethodError('agent.quota_exceeded', 'The subscription is used up', at ? {resetsAt: at} : {}));
    } else if (error) job.done.reject(new MethodError('agent.turn_failed', said));
    else if (!job.verified || !said || /image_gen__imagegen is not a function/.test(said)) job.done.reject(unavailable('This Codex or this subscription cannot generate images'));
    else job.done.reject(new MethodError('agent.turn_failed', said));
  }

  /**
   * @param {{prompt: string, references?: {name: string, data: Buffer}[], transparentBackground?: boolean, signal?: AbortSignal}} options
   * @returns {Promise<{data: Buffer, width: number, height: number, bytes: number}>}
   */
  generate(image) { return this.reserved(draw => draw(image), image); }
  /** Takes a turn of the account before the files are read: they stay in memory. run gets the function that draws. Waits for a switch of the account. */
  reserved(run, {signal} = {}) { return this.#gate.pass(() => this.#gate.enter(() => this.#inTurn(run)), {signal}); }
  /** For a switch of the account that does not wait. */
  interruptAll() { for (const stop of this.#running) stop(); }
  async #inTurn(run) {
    const release = this.#slot();
    try { return await run(image => this.#generate(image)); } finally { release(); }
  }
  async #generate({prompt, references = [], transparentBackground, signal}) {
    if (references.length > MAX_REFERENCES) throw new MethodError('invalid_input', `At most ${MAX_REFERENCES} references`, {path: '/references'});
    const types = references.map(({name, data}) => {
      if (data.length > MAX_REFERENCE_BYTES) throw new MethodError('invalid_input', `${name} is larger than 20 MB`, {path: '/references'});
      return imageType(data) ?? (() => { throw new MethodError('invalid_input', `${name} is not a PNG, JPEG or WebP image`, {path: '/references'}); })();
    });
    if (signal?.aborted) throw cancelled();
    const job = {verified: false, output: undefined, refusal: undefined, params: {prompt}, done: Promise.withResolvers(), ended: Promise.withResolvers()};
    job.done.promise.catch(() => {});
    if (references.length) job.params.num_last_images_to_include = references.length;
    if (transparentBackground) job.params.transparent_background = true;
    const abort = () => job.done.reject(cancelled());
    signal?.addEventListener('abort', abort, {once: true});
    const stopped = () => job.done.reject(new MethodError('agent.turn_failed', 'The image was interrupted by a switch of the account'));
    this.#running.add(stopped);
    let thread = null, turn = null, timer;
    try {
      ({thread} = await this.#server.rpc('thread/start', {cwd: this.#server.emptyDir, ephemeral: true, environments: [], experimentalRawEvents: true, dynamicTools: TOOLS,
        config: {features: {code_mode: true, image_generation: true}, project_doc_max_bytes: 0, web_search: 'disabled'}}));
      this.#jobs.set(thread.id, job);
      timer = setTimeout(() => job.done.reject(new MethodError('agent.turn_failed', 'The image was not ready in time')), LIMIT_MS);
      ({turn} = await this.#server.rpc('turn/start', {threadId: thread.id, input: [...references.map(({data}, i) => imageInput(data, types[i])), {type: 'text', text: ASK}], environments: []}));
      const data = await job.done.promise;
      return measured(data);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      this.#running.delete(stopped);
      if (turn) await this.#stop(thread.id, turn.id, job);
      if (thread) { this.#jobs.delete(thread.id); await this.#server.rpc('thread/unsubscribe', {threadId: thread.id}).catch(() => {}); rmSync(join(this.#generated, thread.id), {recursive: true, force: true}); }
    }
  }
  /** What the model would say about the image costs time and tokens; nobody reads it. */
  async #stop(threadId, turnId, job) {
    let over = false, timer;
    const late = new Promise(r => { timer = setTimeout(r, END_MS); });
    void Promise.race([job.ended.promise, late]).then(() => { over = true; });
    // Codex names a turn a little before it can be interrupted.
    while (!over) {
      const refused = await this.#server.rpc('turn/interrupt', {threadId, turnId}).then(() => null, e => e);
      if (!refused) { await Promise.race([job.ended.promise, late]); break; }
      if (!/no active turn/.test(refused.message)) { this.#log(`an image session did not stop: ${refused.code}`); break; }
      await new Promise(r => setTimeout(r, 20));
    }
    clearTimeout(timer);
  }

  /** Draws from files into a file for an agent, with the rights of its lease. See drawFiles. Its turn holds a switch of the account, so this must not wait for one. */
  async drawTo(options) {
    const {data: _, ...result} = await this.#inTurn(draw => drawFiles(draw, options));
    return result;
  }
}

/**
 * @param {(image: object) => Promise<{data: Buffer, width: number, height: number, bytes: number}>} generate
 * @param {{files: {read(path: string, options: object): Promise<Buffer>, check(path: string): Promise<void>, write(path: string, data: Buffer): Promise<void>} | null, prompt: string, references?: string[], out?: string, transparentBackground?: boolean, signal?: AbortSignal}} options
 */
export async function drawFiles(generate, {files, references = [], out, ...options}) {
  if (references.length > MAX_REFERENCES) throw new MethodError('invalid_input', `At most ${MAX_REFERENCES} references`, {path: '/references'});
  for (const path of [...references, ...(out !== undefined ? [out] : [])]) if (!path.startsWith('/')) throw new MethodError('invalid_input', `${path} is not an absolute path`);
  // An image takes a part of the subscription; do not draw one that cannot be saved.
  if (out !== undefined) await files.check(out);
  const read = await Promise.all(references.map(async name => ({name, data: await files.read(name, {limit: MAX_REFERENCE_BYTES})})));
  const {data, ...size} = await generate({...options, references: read});
  if (out !== undefined) await files.write(out, data);
  return {data, ...(out !== undefined ? {path: out} : {}), ...size};
}
