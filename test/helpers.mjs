// A home of Codex whose model is a stand-in on localhost.
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AppServer } from '../src/server.mjs';
import { providerConfig } from './provider.mjs';

export { fakeProvider } from './provider.mjs';

/** A folder for the APP where Codex talks to the stand-in. Its config.toml is read like a user's. */
export function codexHome(provider) {
  const home = mkdtempSync(join(tmpdir(), 'codex-app-'));
  mkdirSync(join(home, 'codex'));
  if (provider) writeFileSync(join(home, 'codex', 'config.toml'), providerConfig(provider));
  return home;
}

export async function startServer(t, {provider, home = codexHome(provider), ...options} = {}) {
  const server = new AppServer({home, log: () => {}, ...options});
  t.after(() => server.stop());
  await server.ready;
  return server;
}
export const once = (server, method, test = () => true) => new Promise(r => { const f = p => { if (test(p)) { server.off(method, f); r(p); } }; server.on(method, f); });
