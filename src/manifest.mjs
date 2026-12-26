// The APP's manifest: the same for the APP with the account and for its profiles.
import { agentFeatures } from '@flinbein/pappai-agent-kit/contract';

const empty = {type: 'object', additionalProperties: false, properties: {}};

/**
 * @param {string} root the absolute path of this package
 * @param {string} node the path of Node
 */
export const manifest = (root, node) => ({
  handlers: {main: {run: {command: node, args: ['--no-warnings', `${root}/src/main.mjs`]}, persistent: true, autorun: true, concurrency: 256}},
  features: {
    ...agentFeatures({title: 'Codex'}),
    'codex.login.start': {type: 'method', handler: 'main', schema: {input: empty}, description: 'Sign in with a ChatGPT subscription: open `url` and enter `userCode`. `agent.status.changed` tells the end. Replaces the account of another APP.'},
    'codex.logout': {type: 'method', handler: 'main', schema: {input: empty}, description: 'Sign out. The sessions stay.'},
  },
});
