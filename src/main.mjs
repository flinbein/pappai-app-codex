// The persistent process of the APP. Its state is in $HOME/.pappai-codex/NODE_ID: a clone of the APP starts empty.
import { accessSync, constants, mkdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createAgent } from '@flinbein/pappai-agent-kit/agent';
import { ConfigStore, validateConfig } from '@flinbein/pappai-agent-kit/config';
import { leaseFiles } from '@flinbein/pappai-agent-kit/files';
import { createRuntime, MethodError } from '@flinbein/pappai-agent-kit/runtime';
import { serveTerminals } from '@flinbein/pappai-agent-kit/terminal';
import { startBackend } from './backend.mjs';
import { imagegenMethods } from './imagegen.mjs';
import { manifest } from './manifest.mjs';
import { redact } from './server.mjs';

const log = message => console.error(redact(message));
process.on('unhandledRejection', e => log(`unhandled: ${e?.name} ${e?.code ?? ''} ${e?.message ?? ''}`));
const {version} = JSON.parse(readFileSync(createRequire(import.meta.url).resolve('@openai/codex/package.json'), 'utf8'));

// The process accepts calls before it knows itself; they wait.
const started = Promise.withResolvers();
started.promise.catch(() => {});
const own = {
  'codex.login.start': () => agent.signIn(({account}) => account.start()),
  'codex.logout': async () => { if (config.get().config.account !== 'self') throw new MethodError('not_logged_in', 'This APP is not signed in'); return (await agent.local()).account.logout(); },
};
let agent, config, terminals;
const names = Object.entries(manifest('', '').features).filter(([, f]) => f.type === 'method' && f.handler === 'main').map(([name]) => name);
const runtime = createRuntime({
  methods: Object.fromEntries(names.map(name => [name, async (input, ctx) => { await started.promise; return (own[name] ?? agent.methods[name])(input, ctx); }])),
  onEvent: event => void started.promise.then(() => agent.onEvent(event)),
  onError: (e, method) => log(`${method}: ${e.name} ${e.code ?? ''} ${e.message}`),
});

const self = (await runtime.me()).id;
const home = join(homedir(), '.pappai-codex', self);
try {
  mkdirSync(home, {recursive: true, mode: 0o700});
  accessSync(home, constants.W_OK);
  config = new ConfigStore(join(home, 'config.json'), {validate: c => validateConfig(c, {imagegen: true})});
  agent = createAgent({
    runtime, self, config, provider: {name: 'codex', title: 'Codex', version, imagegen: true}, log,
    startBackend: (publish, limits) => startBackend({runtime, home, publish, limits, log, onStatus: (_, {signedIn = false}) => void (signedIn ? agent.signedIn() : agent.statusChanged()).catch(e => log(e.message))}),
  });
  Object.assign(own, imagegenMethods({agent, config, leaseFiles}));
  terminals = await serveTerminals({agent, log});
  started.resolve();
  await agent.start();
} catch (e) {
  log(`the APP cannot work: ${e.message}`);
  started.reject(new MethodError('home_unavailable', `This APP keeps its sign-in and sessions in $HOME and cannot use ${homedir()}: ${e.message}`));
}
await runtime.closed;
await terminals?.close();
await agent?.stop();
process.exit(0);
