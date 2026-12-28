// The models of Codex with those that it hides: older ones and a few of special use. The account may use them all the same.

// The terminal knows these two by name. In a session with the first, /model offers no other model, and choosing it from the
// list does nothing; the second turns the list into another one. So a window knows them by names of their own.
const NAMES = {__proto__: null, 'gpt-reserve': 'reserve', 'codex-auto-review': 'auto-review'};
const REAL = {__proto__: null, ...Object.fromEntries(Object.entries(NAMES).map(([real, name]) => [name, real]))};
export const windowName = model => NAMES[model] ?? model;
export const realName = model => REAL[model] ?? model;

// Models for special work need an access of their own, which Codex handles itself.
const offered = m => m.hidden && !m.modelSpecialty;
const describe = m => `Hidden by Codex. ${m.description ?? ''}`.trim();

/** For agent.models and the form: the hidden ones last. */
export async function listModels(server) {
  const all = [];
  for (let cursor = null; ;) {
    const {data, nextCursor} = await server.rpc('model/list', {cursor, includeHidden: true});
    all.push(...data);
    if (!(cursor = nextCursor)) break;
  }
  return [...all.filter(m => !m.hidden), ...all.filter(offered)].map(m => ({id: m.model, name: m.displayName, description: m.hidden ? describe(m) : m.description,
    efforts: m.supportedReasoningEfforts.map(e => e.reasoningEffort), defaultEffort: m.defaultReasoningEffort, isDefault: m.isDefault, ...(m.hidden ? {hidden: true} : {})}));
}

/** A page of model/list for the terminal, whose /model offers only what is not hidden, also by name. */
export function showModels(page) {
  // It would ask at every start to leave a model with an upgrade, and here it was chosen on purpose.
  const shown = page.data.filter(offered).map(m => ({...m, id: windowName(m.id), model: windowName(m.model), hidden: false, description: describe(m), upgrade: null, upgradeInfo: null, availabilityNux: null}));
  return {...page, data: [...page.data.filter(m => !m.hidden), ...shown, ...page.data.filter(m => m.hidden && (!offered(m) || m.model in NAMES))]};
}
