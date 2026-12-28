// The sign-in with a ChatGPT subscription. Only Codex itself reads and writes its credentials.
import { MethodError } from '@flinbein/pappai-agent-kit/runtime';

// Codex does not say how long a code lives; the page of OpenAI gives 15 minutes.
const CODE_MS = 15 * 60_000;

export class Account {
  #server; #now; #listeners = new Set(); #expired = false; #login = null;
  /** {url, userCode, expiresAt} while a sign-in waits for the browser, {error} after one that failed, else null. */
  signIn = null;

  constructor(server, {now = Date.now} = {}) {
    this.#server = server; this.#now = now;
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

  /** A turn was refused because the sign-in is not valid any more. */
  expired() {
    if (this.#expired) return;
    this.#expired = true;
    this.#changed({state: 'expired'});
  }

  async status() {
    const {account, requiresOpenaiAuth} = await this.#server.rpc('account/read', {});
    if (!account) return {state: requiresOpenaiAuth ? 'login_required' : 'ok'};
    return {state: this.#expired ? 'expired' : 'ok', ...(account.email ? {label: account.email} : {}), ...(account.planType ? {plan: account.planType} : {})};
  }

  async start() {
    const {loginId, verificationUrl, userCode} = await this.#server.rpc('account/login/start', {type: 'chatgptDeviceCode'});
    this.#login = loginId;
    return this.signIn = {url: verificationUrl, userCode, expiresAt: new Date(this.#now() + CODE_MS).toISOString()};
  }

  async cancel() {
    const loginId = this.#login;
    this.#login = this.signIn = null;
    if (loginId) await this.#server.rpc('account/login/cancel', {loginId});
  }

  async logout() {
    if (!(await this.#server.rpc('account/read', {})).account) throw new MethodError('not_logged_in', 'This APP is not signed in');
    await this.#server.rpc('account/logout', {});
    this.#expired = false;
    this.#changed(await this.status());
    return {};
  }
}
