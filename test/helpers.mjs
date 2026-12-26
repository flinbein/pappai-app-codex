// A home of Codex whose model is a stand-in on localhost: it records every request and answers as the test says.
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AppServer } from '../src/server.mjs';

/** answer(request, last): {text} | {call: {name, namespace?, args}} | {calls: […]} | {status}; `last` is the JSON of the last input item. */
export async function fakeProvider(t, answer = () => ({text: 'ok'})) {
  const provider = {requests: [], answer};
  const server = createServer(async (req, res) => {
    const parts = [];
    for await (const p of req) parts.push(p);
    const body = JSON.parse(Buffer.concat(parts).toString() || '{}');
    if (!req.url.endsWith('/responses')) { res.writeHead(404).end(); return; }
    provider.requests.push(body);
    const a = await provider.answer(body, JSON.stringify(body.input.at(-1)));
    if (a.status) { res.writeHead(a.status, {'content-type': 'application/json'}).end(JSON.stringify({error: {message: a.message ?? 'refused', type: 'x', code: a.code}})); return; }
    const n = `${provider.requests.length}`;
    const calls = a.calls ?? (a.call ? [a.call] : []);
    const items = calls.length ? calls.map((c, i) => ({type: 'function_call', id: `fc_${n}_${i}`, call_id: `call_${n}_${i}`, name: c.name, ...(c.namespace ? {namespace: c.namespace} : {}), arguments: JSON.stringify(c.args ?? {})}))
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

/** A folder for the APP where Codex talks to the stand-in. Its config.toml is read like a user's. */
export function codexHome(provider) {
  const home = mkdtempSync(join(tmpdir(), 'codex-app-'));
  mkdirSync(join(home, 'codex'));
  if (provider) writeFileSync(join(home, 'codex', 'config.toml'), `model = "gpt-5.4"\nmodel_provider = "stub"\n[model_providers.stub]\nname = "stub"\nbase_url = "${provider.url}"\nwire_api = "responses"\nsupports_websockets = false\nrequest_max_retries = 0\nstream_max_retries = 0\n`);
  return home;
}

export async function startServer(t, {provider, home = codexHome(provider), ...options} = {}) {
  const server = new AppServer({home, log: () => {}, ...options});
  t.after(() => server.stop());
  await server.ready;
  return server;
}
export const once = (server, method, test = () => true) => new Promise(r => { const f = p => { if (test(p)) { server.off(method, f); r(p); } }; server.on(method, f); });
