// A stand-in for the model on localhost: it records every request and answers as the test says.
import { createServer } from 'node:http';

/** answer(request, last): {text} | {call: {name, namespace?, args}} | {calls: […]} | {exec: SCRIPT} | {status, message?, code?, type?}; `last` is the JSON of the last input item. */
/** models: what GET /models answers, or a status; keys: those it accepts, any without them. */
export async function fakeProvider(t, answer = () => ({text: 'ok'}), {models = 404, keys = null} = {}) {
  const provider = {requests: [], answer, models, keys};
  const server = createServer(async (req, res) => {
    const parts = [];
    for await (const p of req) parts.push(p);
    const body = JSON.parse(Buffer.concat(parts).toString() || '{}');
    const say = (status, value) => { res.writeHead(status, {'content-type': 'application/json'}).end(JSON.stringify(value)); };
    if (provider.keys && !provider.keys.includes(req.headers.authorization?.replace('Bearer ', ''))) { say(401, {error: {message: `Invalid key ${req.headers.authorization}`}}); return; }
    if (req.url.endsWith('/models') && req.method === 'GET' && typeof provider.models !== 'number') { say(200, provider.models); return; }
    if (req.url.endsWith('/responses') && !body.input) { say(400, {error: {message: 'missing input'}}); return; }
    if (!req.url.endsWith('/responses')) { res.writeHead(404).end(); return; }
    provider.requests.push(body);
    provider.auth = req.headers.authorization;
    const a = await provider.answer(body, JSON.stringify(body.input.at(-1)));
    if (a.status) { res.writeHead(a.status, {'content-type': 'application/json'}).end(JSON.stringify({error: {message: a.message ?? 'refused', type: a.type ?? 'x', code: a.code}})); return; }
    const n = `${provider.requests.length}`;
    const calls = a.calls ?? (a.call ? [a.call] : []);
    const items = a.exec !== undefined ? [{type: 'custom_tool_call', id: `ctc_${n}`, call_id: `call_${n}`, name: 'exec', input: a.exec}] : calls.length ? calls.map((c, i) => ({type: 'function_call', id: `fc_${n}_${i}`, call_id: `call_${n}_${i}`, name: c.name, ...(c.namespace ? {namespace: c.namespace} : {}), arguments: JSON.stringify(c.args ?? {})}))
      : [{type: 'message', id: `msg_${n}`, role: 'assistant', status: 'completed', content: [{type: 'output_text', text: a.text, annotations: []}], ...(a.phase ? {phase: a.phase} : {})}];
    const usage = {input_tokens: 10, input_tokens_details: null, output_tokens: 5, output_tokens_details: null, total_tokens: 15};
    res.writeHead(200, {'content-type': 'text/event-stream'});
    res.end([{type: 'response.created', response: {id: `r${n}`}}, ...items.map((item, i) => ({type: 'response.output_item.done', output_index: i, item})), {type: 'response.completed', response: {id: `r${n}`, usage}}]
      .map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''));
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(() => { server.closeAllConnections(); server.close(); });
  provider.url = `http://127.0.0.1:${server.address().port}/v1`;
  return provider;
}

/** The config.toml that sends Codex to the stand-in. */
export const providerConfig = provider => `model = "gpt-5.4"\nmodel_provider = "stub"\n[model_providers.stub]\nname = "stub"\nbase_url = "${provider.url}"\nwire_api = "responses"\nsupports_websockets = false\nrequest_max_retries = 0\nstream_max_retries = 0\n`;
