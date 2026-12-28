// The APP's manifest: the same for the APP with the account and for its profiles.
import { agentFeatures } from '@flinbein/pappai-agent-kit/contract';
import { terminalHandler } from '@flinbein/pappai-agent-kit/terminal';
import { MAX_REFERENCES } from './images.mjs';

const empty = {type: 'object', additionalProperties: false, properties: {}};

/**
 * @param {string} root the absolute path of this package
 * @param {string} node the path of Node
 */
export const manifest = (root, node) => ({
  handlers: {terminal: terminalHandler(node, `${root}/src/terminal/main.mjs`), main: {run: {command: node, args: ['--no-warnings', `${root}/src/main.mjs`]}, persistent: true, autorun: true, concurrency: 256}},
  features: {
    ...agentFeatures({title: 'Codex', imagegen: true, terminal: {name: 'codex.terminal', handler: 'terminal'}}),
    codex: {type: 'document', description: 'Codex itself: its terminal, the sign-in and images.', doc: 'Begin with `codex.terminal`: sign in there, choose the connections and settings, and work in sessions. `codex.login.start`, `codex.logout` and `agent.config.set` do the same for scripts.'},
    'codex.login': {type: 'document', description: 'Sign in without a terminal.', doc: 'The page Account of `codex.terminal` does the same.'},
    'codex.login.start': {type: 'method', handler: 'main', schema: {input: empty}, description: 'Sign in with a ChatGPT subscription: open `url` and enter `userCode`. `agent.status.changed` tells the end. Replaces the account of another APP.'},
    'codex.logout': {type: 'method', handler: 'main', schema: {input: empty}, description: 'Sign out. The sessions stay.'},
    'codex.imagegen': {type: 'method', handler: 'main', description: 'Generate an image and save it as PNG in `out`, or send it to stdout. Takes up to a few minutes.', timeoutMs: null, streams: {stdout: 'optional'},
      lease: 'The files in `references` to read and `out` to write. A path that does not exist cannot be lent: for a new file lend its folder.', schema: {input: {type: 'object', additionalProperties: false, required: ['prompt'], properties: {
        prompt: {type: 'string', minLength: 1, description: 'What to draw, and what to take from each reference.'},
        references: {type: 'array', maxItems: MAX_REFERENCES, items: {type: 'string'}, description: 'Absolute paths of PNG, JPEG or WebP images, 20 MB each.'},
        out: {type: 'string', description: 'Absolute path of the PNG to create or replace.'},
        transparentBackground: {type: 'boolean'}}}}},
    'account.imagegen': {type: 'method', handler: 'main', schema: {input: empty}, description: 'For `codex.imagegen` of profiles.', timeoutMs: null, streams: {stdin: 'required', stdout: 'required'}},
  },
});
