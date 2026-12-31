// The sign-in with a ChatGPT subscription. Only Codex itself reads and writes its credentials.
import { networkInterfaces } from 'node:os';
import { MethodError } from '@flinbein/pappai-agent-kit/runtime';

// Codex does not say how long a code lives; the page of OpenAI gives 15 minutes.
const CODE_MS = 15 * 60_000;
// A sandbox without a network has at most the loopback.
const hasNetwork = () => Object.values(networkInterfaces()).flat().some(a => !a.internal);

/** The account in use of a provider with keys. Codex would be content without one. */
export class KeyAccount {
  #key; #remove; #expired = false; #listeners = new Set();
  /** There is nothing to wait for. */
  signIn = null;

  /** key: that of the account in use, or null; remove: takes it away, also out of Codex */
  constructor({key, remove}) { this.#key = key; this.#remove = remove; }
  onChange(listener) { this.#listeners.add(listener); return () => this.#listeners.delete(listener); }
  #changed(status) { for (const l of this.#listeners) l(status, {}); }
  replaced() { this.#expired = false; }
  expired() {
    if (this.#expired) return;
    this.#expired = true;
    void this.status().then(s => this.#changed(s));
  }
  async status() {
    if (!this.#key()) return {state: 'login_required'};
    return this.#expired ? {state: 'expired', hint: 'The provider does not accept the key any more. Replace it on the page Account'} : {state: 'ok'};
  }
  async cancel() {}
  async logout() {
    if (!this.#key()) throw new MethodError('not_logged_in', 'This APP is not signed in');
    await this.#remove();
    this.#expired = false;
    this.#changed(await this.status());
    return {};
  }
}

export class Account {
  #server; #now; #online; #networkAllowed; #listeners = new Set(); #expired = false; #login = null;
  /** {url, userCode, expiresAt} while a sign-in waits for the browser, {error} after one that failed, else null. */
  signIn = null;

  /** networkAllowed: whether the permissions of the APP open the network now; a process has what they opened at its start. */
  constructor(server, {now = Date.now, online = hasNetwork, networkAllowed = async () => false} = {}) {
    this.#server = server; this.#now = now; this.#online = online; this.#networkAllowed = networkAllowed;
    // A Codex that starts again does not know the code.
    server.on('lost', () => { if (this.#login) { this.#login = null; this.signIn = {error: 'Codex has restarted: sign in again'}; } });
    server.on('account/login/completed', async ({loginId, success}) => {
      if (success) this.#expired = false;
      // One that was cancelled or started again also ends, later.
      if (success || loginId === this.#login) { this.#login = null; this.signIn = success ? null : {error: 'The sign-in failed or ran out of time'}; }
      const status = await this.status().catch(() => ({state: 'error'}));
      this.#changed(success ? status : {...status, error: 'The sign-in failed or ran out of time'}, {signedIn: success});
    });
  }
  onChange(listener) { this.#listeners.add(listener); return () => this.#listeners.delete(listener); }
  #changed(status, news = {}) { for (const l of this.#listeners) l(status, news); }

  /** Another account is in its place. */
  replaced() { this.#expired = false; }

  /** A turn was refused because the sign-in is not valid any more. */
  expired() {
    if (this.#expired) return;
    this.#expired = true;
    this.#changed({state: 'expired'});
  }

  async status() {
    let read;
    try { read = await this.#server.rpc('account/read', {}); } catch (e) {
      // OpenAI has taken the sign-in back, so Codex cannot even name the account.
      if (/log out and sign in again/i.test(e.message)) return {state: 'expired'};
      throw e;
    }
    const {account, requiresOpenaiAuth} = read;
    if (!account) return {state: requiresOpenaiAuth ? 'login_required' : 'ok'};
    return {state: this.#expired ? 'expired' : 'ok', ...(account.email ? {label: account.email} : {}), ...(account.planType ? {plan: account.planType} : {})};
  }

  async start() {
    const {loginId, verificationUrl, userCode} = await this.#server.rpc('account/login/start', {type: 'chatgptDeviceCode'}).catch(async e => {
      if (this.#online()) throw e;
      throw new MethodError('no_network', await this.#networkAllowed().catch(() => false)
        ? 'Codex has no network yet: this APP was started before the network was allowed. Restart the APP'
        : 'Codex has no network. This APP, and every team above it that limits permissions, needs {"network":true}. Allow it and restart the APP');
    });
    this.#login = loginId;
    return this.signIn = {url: verificationUrl, userCode, expiresAt: new Date(this.#now() + CODE_MS).toISOString()};
  }

  async cancel() {
    const loginId = this.#login;
    this.#login = this.signIn = null;
    if (loginId) await this.#server.rpc('account/login/cancel', {loginId});
  }

  async logout() {
    if ((await this.status()).state === 'login_required') throw new MethodError('not_logged_in', 'This APP is not signed in');
    await this.#server.rpc('account/logout', {});
    this.#expired = false;
    this.#changed(await this.status());
    return {};
  }
}
