// Images for the callers of an APP: codex.imagegen, and account.imagegen behind it for profiles. A profile reads and
// writes the files itself, with the lease of the call, and sends the main APP only their bytes.
import { spawnMcp } from '@flinbein/pappai-agent-kit/bridge';
import { MethodError } from '@flinbein/pappai-agent-kit/runtime';
import { MAX_REFERENCES, MAX_REFERENCE_BYTES, cancelled, drawFiles, measured } from './images.mjs';

const HEAD_LIMIT = 4 * 2 ** 20;
const UNREACHABLE = new Set(['closed', 'pappai.lease_suspended', 'pappai.app_stopped']);
const invalid = (message, path) => new MethodError('invalid_input', message, path ? {path} : undefined);

const deliver = (stream, data) => new Promise((resolve, reject) => { stream.once('error', reject); stream.end(data, resolve); });
async function collect(stream) {
  const parts = [];
  for await (const p of stream) parts.push(Buffer.from(p));
  return Buffer.concat(parts);
}

/** What a profile sends: a line of JSON, {prompt, transparentBackground?, references: [{name, size}]}, and the references one after another. */
const pack = ({prompt, transparentBackground, references = []}) =>
  [Buffer.from(JSON.stringify({prompt, transparentBackground, references: references.map(({name, data}) => ({name, size: data.length}))}) + '\n'), ...references.map(r => r.data)];
async function unpack(stream) {
  const parts = [];
  let size = 0;
  for await (const p of stream) {
    if ((size += p.length) > HEAD_LIMIT + MAX_REFERENCES * MAX_REFERENCE_BYTES) throw invalid('The input is too large');
    parts.push(Buffer.from(p));
  }
  const all = Buffer.concat(parts), end = all.indexOf('\n');
  let head = null;
  if (end >= 0 && end <= HEAD_LIMIT) try { head = JSON.parse(all.toString('utf8', 0, end)); } catch { /* below */ }
  const {prompt, transparentBackground = false, references} = head ?? {};
  if (typeof prompt !== 'string' || !prompt || typeof transparentBackground !== 'boolean' || !Array.isArray(references) || references.length > MAX_REFERENCES
    || !references.every(r => typeof r?.name === 'string' && Number.isSafeInteger(r.size) && r.size >= 0)) throw invalid('Expected a line with the parameters of the image');
  let at = end + 1;
  const read = references.map(({name, size}) => ({name, data: all.subarray(at, at += size)}));
  if (at !== all.length) throw invalid('The references are not as long as announced');
  return {prompt, transparentBackground, references: read};
}

/**
 * @param {object} options
 * @param {object} options.agent of createAgent; its backend has `images`
 * @param {{get(): {config: {imagegen: boolean, provider?: {name: string}}}}} options.config
 * @param {(lease: string) => Promise<object>} options.leaseFiles
 */
export function imagegenMethods({agent, config, leaseFiles, spawn = spawnMcp}) {
  /** The account of the main APP draws. */
  async function remote({signal, ...image}) {
    const {lease, main} = await agent.account();
    if (signal?.aborted) throw cancelled();
    const child = spawn('pappai', ['--as', lease, 'call', main, 'account.imagegen', '{}', '--stdin', '--stdout'])();
    const stop = () => child.kill();
    signal?.addEventListener('abort', stop, {once: true});
    try {
      // A refusal may come before everything is sent.
      child.stdin.on('error', () => {});
      for (const part of pack(image)) child.stdin.write(part);
      child.stdin.end();
      const [data, {error}] = await Promise.all([collect(child.stdout), child.closed]);
      if (signal?.aborted) throw cancelled();
      if (error && UNREACHABLE.has(error.code)) throw new MethodError('account_unavailable', 'The account is not available: the main APP is stopped or does not answer', {state: 'main_unreachable'});
      if (error) throw new MethodError(error.code, error.message, error.data);
      return measured(data);
    } finally { signal?.removeEventListener('abort', stop); }
  }

  const possible = () => {
    const {provider} = config.get().config;
    if (provider) throw new MethodError('imagegen_disabled', `Codex generates images only with OpenAI, and this APP works with ${provider.name}`);
  };

  return {
    'codex.imagegen': async ({prompt, references = [], out, transparentBackground}, {call, signal, stdout}) => {
      if (!agent.mode) throw new MethodError('unconfigured', 'This APP has no account yet: sign in, or set `account` with agent.config.set');
      possible();
      if (!config.get().config.imagegen) throw new MethodError('imagegen_disabled', 'Image generation is off in the configuration of this APP');
      if (out === undefined && !call.streams?.stdout) throw invalid('Give a path in `out`, or take the image from stdout', '/out');
      if (!call.lent && (out !== undefined || references.length)) throw new MethodError('permission_denied', 'Lend the files with the call: the references with --read, `out` with --write');
      const files = call.lent ? await leaseFiles(call.lent) : null;
      try {
        const draw = generate => drawFiles(generate, {files, prompt, references, out, transparentBackground, signal});
        const {data, ...result} = agent.mode === 'self' ? await (await agent.local()).images.reserved(draw, {signal}) : await draw(remote);
        if (out === undefined) await deliver(await stdout(), data);
        return result;
      } finally { files?.close(); }
    },
    'account.imagegen': async (_, {call, signal, stdin, stdout}) => {
      await agent.checkAccount({call});
      possible();
      const {data, ...size} = await (await agent.local()).images.reserved(async draw => draw({...await unpack(await stdin()), signal}), {signal});
      await deliver(await stdout(), data);
      return size;
    },
  };
}
