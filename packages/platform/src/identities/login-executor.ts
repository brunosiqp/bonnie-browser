import { type PageDriver, StepError, type Target } from '../automation/page-driver.js';
import { withPageLib } from '../automation/page-lib.js';
import { delay } from '../util/ids.js';

export type SecondFactorMode = 'auto' | 'none' | 'totp' | 'email' | 'event';

/** Login settings with every URL made absolute. */
export interface ResolvedLogin {
  mode: 'steps' | 'manual';
  loginUrl: string;
  /** Page that is only reachable when logged in; used to verify the session. */
  verifyUrl: string;
  /** Element that only exists when logged in. */
  verifySelector?: string;
  selectors: { username?: string; password?: string; submit?: string; otp?: string; otp_submit?: string };
  secondFactor: SecondFactorMode;
  timeoutMs: number;
  /** Hand over to a human when the deterministic steps cannot finish. */
  manualFallback: boolean;
}

export interface LoginOutcome {
  status: 'authenticated' | 'failed';
  /** `profile`: the stored browser state was still valid. `task`: the login steps ran. `mixed`: a human took part. */
  method: 'profile' | 'task' | 'mixed';
  error?: string;
}

export interface ExternalSignal {
  /** One-time code to type into the page. */
  code?: string;
  /** The challenge was approved elsewhere (e.g. a push notification); just keep waiting for the page. */
  approved?: boolean;
}

export interface LoginDeps {
  driver: PageDriver;
  login: ResolvedLogin;
  /** Text typed into the fields; normally `<secret>…</secret>` placeholders resolved by the driver. */
  usernameText?: string;
  passwordText?: string;
  totp?: () => string;
  inboxCode?: (since: Date, timeoutMs: number) => Promise<string>;
  /** Waits for an out-of-band signal, announcing why it is needed. */
  waitForSignal(reason: string, timeoutMs: number): Promise<ExternalSignal>;
  /**
   * Announces that a human must act in the live view. `declined` settles when
   * the human refuses; `close` withdraws the request.
   */
  requestHuman(reason: string): { declined: Promise<void>; close(): void };
}

interface LoginPageState {
  url: string;
  hasUsername: boolean;
  hasPassword: boolean;
  hasOtp: boolean;
  hasSubmit: boolean;
  submitDisabled: boolean;
  error: string;
}

const MARK = 'data-bonnie-login';
const field = (name: string): Target => ({ selector: `[${MARK}="${name}"]` });

/**
 * Finds the login controls, by the configured selectors or by heuristics, and
 * tags them so the driver can address them.
 */
function detectScript(selectors: ResolvedLogin['selectors']): string {
  return withPageLib(`
    const selectors = ${JSON.stringify(selectors)};
    for (const old of document.querySelectorAll('[${MARK}]')) old.removeAttribute('${MARK}');
    const visible = (selector) => {
      try { return Array.from(document.querySelectorAll(selector)).filter(__bn.isVisible); } catch (error) { return []; }
    };
    const first = (selector) => visible(selector)[0] || null;
    const hint = (el) => [el.name, el.id, el.getAttribute('placeholder'), el.getAttribute('aria-label'), el.getAttribute('autocomplete'), __bn.nameOf(el)].join(' ').toLowerCase();
    const textInputs = visible('input:not([type]),input[type=text],input[type=email],input[type=tel],input[type=number]');

    const password = selectors.password ? first(selectors.password) : first('input[type=password]');
    let otp = selectors.otp ? first(selectors.otp) : first('input[autocomplete="one-time-code"]');
    if (!otp && !selectors.otp && !password) {
      otp = textInputs.find((el) => /otp|one.?time|verif|2fa|mfa|passcode|auth.?code|security.?code|\\bcode\\b|token/.test(hint(el))) || null;
    }
    let username = null;
    if (selectors.username) username = first(selectors.username);
    else if (!otp) {
      const candidates = textInputs.filter((el) => el !== otp);
      const scoped = password && password.form ? candidates.filter((el) => el.form === password.form) : candidates;
      const pool = scoped.length ? scoped : candidates;
      username = pool.find((el) => el.type === 'email' || /user|email|e-mail|login|account|identifier/.test(hint(el)))
        || (password || pool.length === 1 ? pool[0] : null) || null;
    }
    const anchor = otp || password || username;
    let submit = null;
    const submitSelector = otp ? (selectors.otp_submit || selectors.submit) : selectors.submit;
    if (submitSelector) submit = first(submitSelector);
    else if (anchor) {
      const root = anchor.form || document;
      const buttons = Array.from(root.querySelectorAll('button,input[type=submit],[role=button]')).filter(__bn.isVisible);
      submit = buttons.find((el) => (el.getAttribute('type') || '').toLowerCase() === 'submit')
        || buttons.find((el) => /log ?in|sign ?in|continue|next|verify|submit|confirm/i.test(__bn.nameOf(el)))
        || (anchor.form ? buttons.find((el) => el.tagName === 'BUTTON' && !el.hasAttribute('type')) : null) || null;
    }
    if (username) username.setAttribute('${MARK}', 'username');
    if (password) password.setAttribute('${MARK}', 'password');
    if (otp) otp.setAttribute('${MARK}', 'otp');
    if (submit) submit.setAttribute('${MARK}', 'submit');
    const alert = first('[role=alert],.error,.alert-danger,.form-error');
    return {
      url: location.href,
      hasUsername: Boolean(username),
      hasPassword: Boolean(password),
      hasOtp: Boolean(otp),
      hasSubmit: Boolean(submit),
      submitDisabled: Boolean(submit && (submit.disabled || submit.getAttribute('aria-disabled') === 'true')),
      error: alert ? __bn.norm(alert.innerText || alert.textContent).slice(0, 200) : '',
    };
  `);
}

function samePath(left: string, right: string): boolean {
  try {
    const a = new URL(left);
    const b = new URL(right);
    return a.host === b.host && a.pathname.replace(/\/+$/, '') === b.pathname.replace(/\/+$/, '');
  } catch {
    return false;
  }
}

function sameHost(left: string, right: string): boolean {
  try {
    return new URL(left).host === new URL(right).host;
  } catch {
    return false;
  }
}

/**
 * Deterministic login over the DevTools Protocol: fill the user name, the
 * password, submit, detect a second factor and answer it. In manual mode (or
 * as a fallback) a human finishes the login in the live view and the executor
 * continues as soon as the logged-in page shows up.
 */
export class LoginExecutor {
  constructor(private readonly deps: LoginDeps) {}

  private detect(): Promise<LoginPageState> {
    return this.deps.driver.evaluate<LoginPageState>(detectScript(this.deps.login.selectors));
  }

  /** Looks at the current page only; never navigates. */
  async isLoggedInHere(): Promise<boolean> {
    const { login, driver } = this.deps;
    if (login.verifySelector) return driver.exists({ selector: login.verifySelector }).catch(() => false);
    const state = await this.detect().catch(() => null);
    if (!state || state.hasPassword || state.hasOtp) return false;
    if (!sameHost(state.url, login.verifyUrl)) return false;
    return samePath(state.url, login.verifyUrl) || !samePath(state.url, login.loginUrl);
  }

  /** Opens the verification page and checks whether the stored state is still logged in. */
  async isLoggedIn(): Promise<boolean> {
    await this.deps.driver.goto(this.deps.login.verifyUrl);
    const landed = await this.deps.driver.url();
    if (!this.deps.login.verifySelector && !samePath(landed, this.deps.login.verifyUrl)) return false;
    return this.isLoggedInHere();
  }

  /** True when the page currently shown asks for credentials of this application. */
  async looksLoggedOut(): Promise<boolean> {
    const state = await this.detect().catch(() => null);
    if (!state || !sameHost(state.url, this.deps.login.loginUrl)) return false;
    if (this.deps.login.verifySelector && (await this.deps.driver.exists({ selector: this.deps.login.verifySelector }).catch(() => false))) {
      return false;
    }
    return state.hasPassword || samePath(state.url, this.deps.login.loginUrl);
  }

  async login(): Promise<LoginOutcome> {
    const { login, driver } = this.deps;
    try {
      await driver.goto(login.loginUrl);
      if (login.mode === 'manual') return await this.manual('Log in to the application in the live view.');
      const outcome = await this.steps();
      if (outcome.status === 'failed' && login.manualFallback) {
        return await this.manual(`Automatic login could not finish (${outcome.error ?? 'unknown reason'}). Complete it in the live view.`);
      }
      return outcome;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { status: 'failed', method: 'task', error: message };
    }
  }

  private async waitForState<T>(probe: (state: LoginPageState) => T | null | Promise<T | null>, timeoutMs: number): Promise<T | null> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const state = await this.detect().catch(() => null);
      if (state) {
        const value = await probe(state);
        if (value !== null) return value;
      }
      if (Date.now() >= deadline) return null;
      await delay(120);
    }
  }

  private async submit(state: LoginPageState): Promise<void> {
    if (state.hasSubmit && !state.submitDisabled) await this.deps.driver.click(field('submit'));
    else await this.deps.driver.press('Enter');
  }

  private async steps(): Promise<LoginOutcome> {
    const { driver, login } = this.deps;
    const fail = (error: string): LoginOutcome => ({ status: 'failed', method: 'task', error });

    let state = await this.waitForState((current) => (current.hasUsername || current.hasPassword || current.hasOtp ? current : null), 8000);
    if (!state) {
      if (await this.isLoggedInHere()) return { status: 'authenticated', method: 'profile' };
      return fail('No login form was found on the login page.');
    }

    if (!state.hasOtp) {
      if (state.hasUsername) {
        if (!this.deps.usernameText) return fail('The identity has no user name.');
        await driver.fill(field('username'), this.deps.usernameText);
      }
      if (!state.hasPassword) {
        // Two-step forms ask for the password on the next screen.
        await this.submit(state);
        state = await this.waitForState((current) => (current.hasPassword || current.hasOtp ? current : null), 10_000);
        if (!state) return fail('The password field never appeared.');
      }
      if (state.hasPassword) {
        if (!this.deps.passwordText) return fail('The identity has no password.');
        await driver.fill(field('password'), this.deps.passwordText);
        state = (await this.detect().catch(() => state)) ?? state;
        if (state.hasSubmit && state.submitDisabled) return fail('The submit button is disabled; the page needs a human check.');
        await this.submit(state);
      }
    }

    const startedAt = new Date(Date.now() - 2000);
    const afterPassword = await this.waitForState<'otp' | 'in' | { error: string }>(async (current) => {
      if (current.hasOtp) return 'otp';
      if (current.hasPassword) return current.error ? { error: current.error } : null;
      return (await this.isLoggedInHere()) ? 'in' : null;
    }, login.timeoutMs);
    if (afterPassword === null) return fail('The page did not react to the credentials in time.');
    if (typeof afterPassword === 'object') return fail(`The credentials were rejected: ${afterPassword.error}`);

    if (afterPassword === 'otp') {
      if (login.secondFactor === 'none') return fail('The site asked for a second factor but the flow does not allow one.');
      for (let attempt = 0; ; attempt += 1) {
        const result = await this.answerSecondFactor(startedAt);
        if (result === 'in') break;
        // A time-based code may be rejected right at a window boundary; try the next one once.
        if (attempt >= 1 || !this.deps.totp || (login.secondFactor !== 'auto' && login.secondFactor !== 'totp')) {
          return fail(result.error);
        }
        await delay(1000);
      }
    }
    return this.confirm('task');
  }

  private async answerSecondFactor(since: Date): Promise<'in' | { error: string }> {
    const { driver, login } = this.deps;
    const mode: SecondFactorMode =
      login.secondFactor !== 'auto' ? login.secondFactor : this.deps.totp ? 'totp' : this.deps.inboxCode ? 'email' : 'event';
    let code: string | undefined;
    if (mode === 'totp') {
      if (!this.deps.totp) return { error: 'The site asked for an authenticator code but the identity has no authenticator secret.' };
      code = this.deps.totp();
    } else if (mode === 'email') {
      if (!this.deps.inboxCode) return { error: 'The site asked for a code sent by e-mail but no inbox is configured.' };
      code = await this.deps.inboxCode(since, login.timeoutMs);
    } else {
      const signal = await this.deps.waitForSignal('second_factor_required', Math.max(login.timeoutMs, 120_000));
      code = signal.code;
    }
    if (code !== undefined) {
      await driver.fill(field('otp'), code, undefined, { sensitive: true });
      const state = await this.detect();
      await this.submit(state);
    }
    const result = await this.waitForState<'in' | { error: string }>(async (current) => {
      if (current.hasOtp || current.hasPassword) return current.error ? { error: current.error } : null;
      return (await this.isLoggedInHere()) ? 'in' : null;
    }, code !== undefined ? login.timeoutMs : Math.max(login.timeoutMs, 120_000));
    return result ?? { error: 'The second factor was not accepted in time.' };
  }

  /** Final check on the verification page. */
  private async confirm(method: LoginOutcome['method']): Promise<LoginOutcome> {
    if (await this.isLoggedInHere()) return { status: 'authenticated', method };
    try {
      if (await this.isLoggedIn()) return { status: 'authenticated', method };
    } catch (error) {
      if (!(error instanceof StepError)) throw error;
    }
    return { status: 'failed', method, error: 'The login finished but the session is not authenticated.' };
  }

  /** Waits for a human to complete the login; continues when the logged-in page is detected. */
  private async manual(reason: string): Promise<LoginOutcome> {
    const human = this.deps.requestHuman(reason);
    let declined = false;
    void human.declined.then(
      () => {
        declined = true;
      },
      () => undefined,
    );
    try {
      const deadline = Date.now() + Math.max(this.deps.login.timeoutMs, 5 * 60_000);
      while (Date.now() < deadline) {
        if (declined) return { status: 'failed', method: 'mixed', error: 'The human declined to log in.' };
        if (await this.isLoggedInHere()) return { status: 'authenticated', method: 'mixed' };
        await delay(250);
      }
      return { status: 'failed', method: 'mixed', error: 'Nobody completed the login in time.' };
    } finally {
      human.close();
    }
  }
}
