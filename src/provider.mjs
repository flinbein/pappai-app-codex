// Another provider with the Responses API: its models, the check of a key and what Codex has to know of it.
import { execFile } from 'node:child_process';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { MethodError } from '@flinbein/pappai-agent-kit/runtime';
import { codexBinary, hide } from './server.mjs';

/** Every session is bound to this ID for good: Codex goes on with a thread only at the provider that began it. */
const ID = 'custom';
/** The variable with the key. */
export const KEY = 'PAPPAI_PROVIDER_KEY';
const ANSWER_MS = 15_000;
/** Of a model whose window nobody tells: small enough for most of them. */
const WINDOW = 128_000;
const EFFORTS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const effortsOf = list => Array.isArray(list) ? EFFORTS.filter(e => list.includes(e)) : [];

/** A redirect could take the key to another host. */
async function ask(fetch, url, key, options = {}) {
  let response;
  try { response = await fetch(url, {...options, headers: {authorization: `Bearer ${key}`, ...options.headers}, redirect: 'error', signal: AbortSignal.timeout(ANSWER_MS)}); } catch (e) {
    throw new MethodError('provider_unreachable', `${new URL(url).host} does not answer${e.cause?.code ? ` (${e.cause.code})` : ''}. Check the address, and that this APP and every team above it may use the network`);
  }
  if (response.status === 401 || response.status === 403) throw new MethodError('invalid_key', `${new URL(url).host} does not accept this key`, {path: '/key'});
  return response;
}

/** Throws when the key or the address is wrong. An empty request is refused before it costs anything; a list of models may be open to everybody. */
export async function checkKey({baseUrl, key, fetch = globalThis.fetch}) {
  const response = await ask(fetch, `${baseUrl}/responses`, key, {method: 'POST', headers: {'content-type': 'application/json'}, body: '{}'});
  await response.body?.cancel();
  if (response.status === 404 || response.status === 405) throw new MethodError('responses_api_missing', `There is no Responses API at ${baseUrl}/responses, and Codex needs it. Check the address`);
  return response.status >= 500 ? [`The key could not be checked: ${new URL(baseUrl).host} answered ${response.status}`] : [];
}

/** One entry of the list. Providers name the same things differently. */
function read(m) {
  const {input_modalities: input, output_modalities: output} = m.architecture ?? m, window = m.context_window ?? m.context_length;
  const lacks = (list, what) => Array.isArray(list) && !list.some(x => String(x).endsWith(what));
  if (lacks(output, 'text') || lacks(m.supported_parameters, 'tools') || lacks(m.endpoints, '/responses')) return [];
  const efforts = effortsOf(m.effort?.supported_levels ?? m.reasoning?.supported_efforts), preset = m.effort?.default_level ?? m.reasoning?.default_effort;
  return [{id: m.id, name: typeof m.name === 'string' && m.name ? m.name : m.id, ...(Number.isSafeInteger(window) && window > 0 ? {window} : {}), efforts,
    ...(efforts.includes(preset) ? {defaultEffort: preset} : {}), ...(Array.isArray(input) ? {images: input.includes('image')} : {})}];
}

/** The models of a provider that can work as an agent, or null when it does not list them. */
export async function readModels({baseUrl, key, fetch = globalThis.fetch}) {
  const response = await ask(fetch, `${baseUrl}/models`, key);
  if (response.status >= 500) throw new MethodError('provider_unreachable', `${new URL(baseUrl).host} answered ${response.status}`);
  const body = response.ok ? await response.json().catch(() => null) : (await response.body?.cancel(), null);
  return Array.isArray(body?.data) ? body.data.filter(m => typeof m?.id === 'string' && m.id).flatMap(read) : null;
}

/** The list with what the configuration says over it, and nothing left open. */
export function mergeModels(found, configured = []) {
  const all = new Map((found ?? []).map(m => [m.id, m]));
  for (const {id, efforts, ...rest} of configured) all.set(id, {name: id, efforts: [], ...all.get(id), id, ...rest, ...(efforts ? {efforts: effortsOf(efforts)} : {})});
  return [...all.values()].map(({id, name, window, efforts, defaultEffort, images = false}) => ({id, name, ...(window ? {window} : {window: WINDOW, guessed: true}), efforts,
    ...(efforts.length ? {defaultEffort: efforts.includes(defaultEffort) ? defaultEffort : efforts.includes('medium') ? 'medium' : efforts[0]} : {}), images}));
}

let base;
/** What the installed Codex itself knows of a model: the instructions and the tools of ours are those of its best one. home: an empty folder */
export const codexBase = home => base ??= promisify(execFile)(codexBinary(), ['debug', 'models'], {env: {PATH: process.env.PATH, HOME: home, CODEX_HOME: home}, maxBuffer: 2 ** 27})
  .then(({stdout}) => JSON.parse(stdout).models.find(m => m.visibility === 'list')).catch(e => { base = undefined; throw new Error(`Codex does not tell its models: ${e.code ?? e.message}`); });

/** The catalogue for Codex. */
export const catalogOf = (models, base) => ({models: models.map((m, priority) => ({...base, slug: m.id, display_name: m.name, description: m.name, priority, visibility: 'list', supported_in_api: true,
  context_window: m.window, max_context_window: m.window, auto_compact_token_limit: null, input_modalities: m.images ? ['text', 'image'] : ['text'],
  supported_reasoning_levels: m.efforts.map(effort => ({effort, description: effort})), default_reasoning_level: m.defaultEffort ?? null,
  // What only OpenAI has.
  tool_mode: null, use_responses_lite: false, supports_search_tool: false, prefer_websockets: false, service_tiers: [], additional_speed_tiers: [], default_service_tier: null, upgrade: null, availability_nux: null}))});

/** catalog: the path of its file, when there are models */
export function providerFlags({baseUrl, name, catalog}) {
  // A string of JSON is one of TOML too, once it has no DEL.
  const text = value => JSON.stringify(value).replaceAll('\x7f', ''), at = `model_providers.${ID}`;
  return [`model_provider="${ID}"`, `${at}.name=${text(name)}`, `${at}.base_url=${text(baseUrl)}`, `${at}.wire_api="responses"`, `${at}.env_key="${KEY}"`, `${at}.supports_websockets=false`, ...(catalog ? [`model_catalog_json=${text(catalog)}`] : []), 'web_search="disabled"'];
}

function write(file, text) {
  writeFileSync(`${file}.new`, text, {mode: 0o600});
  renameSync(`${file}.new`, file);
}

const described = (models, preset) => models.map(({id, name, efforts, defaultEffort, guessed}) => ({id, name, description: guessed ? `Its window is not known: ${WINDOW / 1000}K tokens are assumed.` : '', efforts, ...(defaultEffort ? {defaultEffort} : {}), isDefault: id === preset}));

/** What an account with this key could choose from, as listModels(). */
export async function keyModels({provider, key: given}) {
  const key = String(given).trim();
  // A key that is no header would be told as a server that is away.
  if (!/^[\x21-\x7e]+$/.test(key)) throw new MethodError('invalid_key', 'A key is one word without spaces', {path: '/key'});
  await checkKey({...provider, key});
  // Not earlier: whoever pastes something else, such as the name of a model, would not see that word again.
  hide(key);
  return described(mergeModels(await readModels({...provider, key}), provider.models));
}

/** The provider of an APP: the keys of its accounts, its models, and what a Codex needs at its start. */
export class Provider {
  #o; #found = null; #models = []; #used = null;

  /**
   * @param {{baseUrl: string, name: string, models?: object[]}} options.config
   * @param {string} options.home  for the list of models and the catalogue
   * @param {string} options.root  the folder with a folder for each account
   */
  constructor(options) {
    this.#o = options;
    try { const {baseUrl, models} = JSON.parse(readFileSync(this.#list, 'utf8')); if (baseUrl === options.config.baseUrl) this.#found = models; } catch { /* none yet */ }
    this.#models = mergeModels(this.#found, options.config.models);
  }
  /** Other models or another name; Codex learns them at its next start. */
  configure(config) { this.#o = {...this.#o, config}; this.#models = mergeModels(this.#found, config.models); }
  get #list() { return join(this.#o.home, 'models.json'); }
  get #catalog() { return join(this.#o.home, 'catalog.json'); }
  #file(id) { return join(this.#o.root, id, 'key'); }

  key(id) {
    let key, baseUrl;
    // It must never go to another provider than the one it was checked at.
    try { [key, baseUrl] = readFileSync(this.#file(id), 'utf8').split('\n'); } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
    hide(key);
    return baseUrl === this.#o.config.baseUrl ? key : null;
  }
  remove(id) { rmSync(this.#file(id), {force: true}); }

  /** Checks a key and keeps it. It is in use after prepare(), use() and a new start of Codex. */
  async add(id, key, {model}) {
    const {config, root} = this.#o, warnings = await checkKey({...config, key});
    hide(key);
    const found = await readModels({...config, key}).catch(e => { if (e.code === 'invalid_key') throw e; return null; });
    this.#check(found ? mergeModels(found, config.models) : this.#models, model);
    mkdirSync(join(root, id), {recursive: true, mode: 0o700});
    write(this.#file(id), `${key}\n${config.baseUrl}\n`);
    return {warnings};
  }
  /** An account needs a model of its own: the provider has no default one, and may have hundreds. */
  #check(models, model) {
    const ids = models.map(m => m.id);
    if (!model) throw new MethodError('model_required', ids.length ? 'Choose the model of this account' : 'Choose the model of this account. The provider does not list its models: describe it in `provider.models` of the configuration first', {path: '/model', models: ids.slice(0, 50), total: ids.length});
    if (!ids.includes(model)) throw new MethodError('model_not_found', `The provider does not list the model ${model}${ids.length ? '' : ': describe it in `provider.models` of the configuration first'}`, {path: '/model'});
  }
  async check({model}) { this.#check(this.#models, model); }

  /** Reads the models with the key of this account and writes them down for Codex. Answers whether the provider still takes the key. */
  async prepare(id) {
    const {config, home, log} = this.#o, key = this.key(id);
    let valid = true;
    if (key) try {
      const found = await readModels({...config, key});
      if (found) { this.#found = found; write(this.#list, JSON.stringify({baseUrl: config.baseUrl, models: found})); }
    } catch (e) { valid = e.code !== 'invalid_key'; log(`the models of the provider were not read: ${e.message}`); }
    this.#models = mergeModels(this.#found, config.models);
    const empty = join(home, 'empty');
    mkdirSync(empty, {recursive: true, mode: 0o700});
    if (this.#models.length) write(this.#catalog, JSON.stringify(catalogOf(this.#models, await codexBase(empty))));
    return valid;
  }
  use(id) { this.#used = id; }
  launch() {
    const key = this.#used && this.key(this.#used);
    return {flags: providerFlags({...this.#o.config, ...(this.#models.length ? {catalog: this.#catalog} : {})}), env: key ? {[KEY]: key} : {}};
  }
  /** As listModels(). preset: the model of the account in use */
  models(preset) {
    return described(this.#models, preset);
  }
}
