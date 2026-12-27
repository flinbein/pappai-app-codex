import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { startBackend } from '../src/backend.mjs';
import { codexHome } from './helpers.mjs';

/** Those of one home: the other test files run at the same time. */
const servers = home => readdirSync('/proc').filter(p => { try { return /^\d+$/.test(p) && readFileSync(`/proc/${p}/cmdline`, 'utf8').includes('app-server') && readFileSync(`/proc/${p}/environ`, 'utf8').includes(home); } catch { return false; } }).length;

test('a backend that does not start leaves no Codex behind', async () => {
  const home = codexHome();
  mkdirSync(join(home, 'sessions.sqlite'));
  for (let i = 0; i < 2; i++) await assert.rejects(startBackend({runtime: {}, home, publish: () => {}, limits: () => ({}), onStatus: () => {}, log: () => {}}));
  assert.equal(servers(home), 0);
});
