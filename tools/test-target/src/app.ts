import { createHash, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type OutgoingHttpHeaders, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import {
  ACCOUNTS,
  COOKIE_PREF_COOKIE,
  PENDING_COOKIE,
  SESSION_COOKIE,
  SITE_NAME,
  TOTP_SECRET,
  type SecondFactor,
  type TestAccount,
} from "./constants.js";
import { esc, renderPage } from "./html.js";
import { getBoundary, parseMultipart } from "./multipart.js";
import { verifyTotp } from "./totp.js";

const MAX_BODY_BYTES = 10 * 1024 * 1024;
const MAX_SLOW_MS = 30_000;
const MAX_SECOND_FACTOR_ATTEMPTS = 5;

export interface Session {
  email: string;
  createdAt: string;
}

export interface PendingLogin {
  email: string;
  method: Exclude<SecondFactor, "none">;
  /** Expected code for the e-mail method. */
  code?: string;
  next: string;
  attempts: number;
}

export interface MailMessage {
  id: string;
  to: string;
  from: string;
  subject: string;
  body: string;
  code: string;
  receivedAt: string;
}

export interface Submission {
  id: string;
  fullName: string;
  plan: string;
  newsletter: boolean;
  contactMethod: string;
  notes: string;
  startDate: string;
  receivedAt: string;
}

export interface UploadRecord {
  id: string;
  fieldName: string;
  filename: string;
  contentType: string;
  size: number;
  sha256: string;
  receivedAt: string;
}

export interface WebhookDelivery {
  id: string;
  method: string;
  path: string;
  query: string;
  headers: Record<string, string>;
  body: string;
  bodyBase64: string;
  size: number;
  receivedAt: string;
}

export interface TargetState {
  startedAt: string;
  sessions: Map<string, Session>;
  pendingLogins: Map<string, PendingLogin>;
  mailbox: Map<string, MailMessage[]>;
  submissions: Submission[];
  uploads: UploadRecord[];
  webhooks: WebhookDelivery[];
  captchaChallenges: Set<string>;
  captchaTokens: Set<string>;
  popupTokens: string[];
  counters: { requests: number; loginSuccess: number; loginFailure: number; captchaSolved: number; pings: number };
}

export interface TargetAppOptions {
  /** TCP port; 0 (default) picks a random free port. */
  port?: number;
}

export interface TargetApp {
  url: string;
  port: number;
  state: TargetState;
  close(): Promise<void>;
}

function createState(): TargetState {
  return {
    startedAt: new Date().toISOString(),
    sessions: new Map(),
    pendingLogins: new Map(),
    mailbox: new Map(),
    submissions: [],
    uploads: [],
    webhooks: [],
    captchaChallenges: new Set(),
    captchaTokens: new Set(),
    popupTokens: [],
    counters: { requests: 0, loginSuccess: 0, loginFailure: 0, captchaSolved: 0, pings: 0 },
  };
}

function resetState(state: TargetState): void {
  state.sessions.clear();
  state.pendingLogins.clear();
  state.mailbox.clear();
  state.submissions.length = 0;
  state.uploads.length = 0;
  state.webhooks.length = 0;
  state.captchaChallenges.clear();
  state.captchaTokens.clear();
  state.popupTokens.length = 0;
  state.counters = { requests: 0, loginSuccess: 0, loginFailure: 0, captchaSolved: 0, pings: 0 };
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

interface Context {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  method: string;
  path: string;
  cookies: Record<string, string>;
  state: TargetState;
  timers: Set<NodeJS.Timeout>;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function newId(bytes = 16): string {
  return randomBytes(bytes).toString("hex");
}

function parseCookies(header: string | undefined): Record<string, string> {
  const cookies: Record<string, string> = {};
  if (!header) return cookies;
  for (const pair of header.split(";")) {
    const eq = pair.indexOf("=");
    if (eq < 0) continue;
    const name = pair.slice(0, eq).trim();
    const raw = pair.slice(eq + 1).trim();
    try {
      cookies[name] = decodeURIComponent(raw);
    } catch {
      cookies[name] = raw;
    }
  }
  return cookies;
}

function cookie(name: string, value: string, options: { httpOnly?: boolean; maxAge?: number } = {}): string {
  let out = `${name}=${encodeURIComponent(value)}; Path=/; SameSite=Lax`;
  if (options.httpOnly) out += "; HttpOnly";
  if (options.maxAge !== undefined) out += `; Max-Age=${options.maxAge}`;
  return out;
}

function clearCookie(name: string): string {
  return `${name}=; Path=/; SameSite=Lax; HttpOnly; Max-Age=0`;
}

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buffer = chunk as Buffer;
    total += buffer.length;
    if (total > MAX_BODY_BYTES) throw new HttpError(413, "Request body too large");
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

async function readForm(req: IncomingMessage): Promise<URLSearchParams> {
  return new URLSearchParams((await readBody(req)).toString("utf8"));
}

function send(ctx: Context, status: number, body: string | Buffer, headers: OutgoingHttpHeaders): void {
  const payload = typeof body === "string" ? Buffer.from(body, "utf8") : body;
  ctx.res.writeHead(status, { "Cache-Control": "no-store", ...headers, "Content-Length": payload.length });
  ctx.res.end(payload);
}

function sendJson(ctx: Context, status: number, value: unknown): void {
  send(ctx, status, JSON.stringify(value, null, 2), { "Content-Type": "application/json; charset=utf-8" });
}

function redirect(ctx: Context, location: string, setCookies: string[] = []): void {
  const headers: OutgoingHttpHeaders = { Location: location };
  if (setCookies.length > 0) headers["Set-Cookie"] = setCookies;
  send(ctx, 303, "", headers);
}

function currentSession(ctx: Context): Session | undefined {
  const id = ctx.cookies[SESSION_COOKIE];
  return id ? ctx.state.sessions.get(id) : undefined;
}

function sendPage(
  ctx: Context,
  status: number,
  title: string,
  body: string,
  extra: { script?: string; setCookies?: string[] } = {},
): void {
  const session = currentSession(ctx);
  const html = renderPage({
    title,
    body,
    path: ctx.path + ctx.url.search,
    hasCookiePreference: ctx.cookies[COOKIE_PREF_COOKIE] !== undefined,
    ...(session ? { sessionEmail: session.email } : {}),
    ...(extra.script ? { script: extra.script } : {}),
  });
  const headers: OutgoingHttpHeaders = { "Content-Type": "text/html; charset=utf-8" };
  if (extra.setCookies && extra.setCookies.length > 0) headers["Set-Cookie"] = extra.setCookies;
  send(ctx, status, html, headers);
}

/** Only same-site absolute paths are accepted as redirect targets. */
function safeLocalPath(value: string | null | undefined, fallback: string): string {
  if (!value || !value.startsWith("/") || value.startsWith("//") || value.includes("\\")) return fallback;
  return value;
}

function safeEqual(a: string, b: string): boolean {
  const left = createHash("sha256").update(a).digest();
  const right = createHash("sha256").update(b).digest();
  return timingSafeEqual(left, right);
}

function findAccount(email: string, password: string): TestAccount | undefined {
  const normalized = email.trim().toLowerCase();
  const account = ACCOUNTS.find((candidate) => candidate.email === normalized);
  // Compare even when the account is unknown so both branches cost the same.
  const matches = safeEqual(password, account?.password ?? "\u0000no-such-account");
  return account && matches ? account : undefined;
}

function sha256Hex(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

function sleep(ctx: Context, ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      ctx.timers.delete(timer);
      resolve();
    }, ms);
    ctx.timers.add(timer);
  });
}

// ---------------------------------------------------------------------------
// Authentication
// ---------------------------------------------------------------------------

const INDEX_PAGES: ReadonlyArray<{ href: string; label: string; description: string }> = [
  { href: "/login", label: "Login", description: "Password login, optional second factor (TOTP or e-mail code)." },
  { href: "/account", label: "Account", description: "Protected page; shows the e-mail and a localStorage visit counter." },
  { href: "/captcha-login", label: "CAPTCHA login", description: "Login gated by a simulated human check." },
  { href: "/mailbox/mail@acme.test", label: "Mailbox", description: "Simulated inbox that receives login codes." },
  { href: "/form", label: "Form", description: "Text, select, checkbox, radio, textarea and date fields." },
  { href: "/upload", label: "Upload", description: "File upload showing name, size and SHA-256." },
  { href: "/downloads", label: "Downloads", description: "CSV and PDF attachments plus a delayed scripted download." },
  { href: "/popup", label: "Popup", description: "window.open and target=_blank pages carrying a token." },
  { href: "/slow?ms=1500", label: "Slow response", description: "Response delayed by the given number of milliseconds." },
  { href: "/flaky", label: "Flaky selector", description: "Button whose id changes on every load." },
  { href: "/console", label: "Console", description: "Emits console messages and a fetch to /api/ping." },
  { href: "/table", label: "Table", description: "25 rows of synthetic data for structured extraction." },
  { href: "/webhook-sink", label: "Webhook sink", description: "Records POSTed bodies and headers." },
  { href: "/api/state", label: "State (JSON)", description: "Summary of the server state." },
];

function loginForm(action: string, next: string, error: string | undefined, extraFields = ""): string {
  return `${error ? `<p role="alert" data-testid="login-error">${esc(error)}</p>` : ""}
<form method="post" action="${esc(action)}" data-testid="login-form" aria-label="Log in">
  <input type="hidden" name="next" value="${esc(next)}">
  <label for="email">E-mail</label>
  <input id="email" name="email" type="email" autocomplete="username" required data-testid="login-email">
  <label for="password">Password</label>
  <input id="password" name="password" type="password" autocomplete="current-password" required data-testid="login-password">
  ${extraFields}
  <div><button type="submit" data-testid="login-submit">Log in</button></div>
</form>
<p>Test accounts: ${ACCOUNTS.map((account) => `<code>${esc(account.email)}</code> (second factor: ${esc(account.secondFactor)})`).join(", ")}.</p>`;
}

function renderLogin(ctx: Context, status: number, next: string, error?: string): void {
  sendPage(ctx, status, "Log in", loginForm("/login", next, error));
}

function captchaFields(challenge: string): string {
  return `<input type="hidden" name="captcha_token" id="captcha-token" value="" data-testid="captcha-token">
  <label class="captcha-box" id="captcha-box" data-testid="captcha-box" data-challenge="${esc(challenge)}" for="captcha-checkbox">
    <input type="checkbox" id="captcha-checkbox" data-testid="captcha-checkbox" disabled aria-describedby="captcha-status">
    I am human
  </label>
  <p id="captcha-status" data-testid="captcha-status" role="status" aria-live="polite">Human verification required.</p>`;
}

const CAPTCHA_SCRIPT = `
(function(){
  var box=document.getElementById('captcha-box');
  var checkbox=document.getElementById('captcha-checkbox');
  var status=document.getElementById('captcha-status');
  var token=document.getElementById('captcha-token');
  var submit=document.querySelector('[data-testid="login-submit"]');
  var armed=false;
  submit.disabled=true;
  box.addEventListener('pointerdown',function(event){
    if(!event.isTrusted||armed)return;
    armed=true;
    checkbox.disabled=false;
    status.textContent='Check the box to continue.';
  },true);
  checkbox.addEventListener('change',function(event){
    if(!event.isTrusted||!armed){checkbox.checked=false;return;}
    if(!checkbox.checked){token.value='';submit.disabled=true;status.textContent='Human verification required.';return;}
    status.textContent='Verifying...';
    fetch('/api/captcha/solve',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({challenge:box.dataset.challenge})})
      .then(function(response){return response.json();})
      .then(function(result){
        if(!result.token){throw new Error('no token');}
        token.value=result.token;
        checkbox.disabled=true;
        submit.disabled=false;
        box.dataset.solved='true';
        status.textContent='Verified. You can log in now.';
      })
      .catch(function(){checkbox.checked=false;status.textContent='Verification failed. Reload the page and try again.';});
  });
})();
`;

function renderCaptchaLogin(ctx: Context, status: number, next: string, error?: string): void {
  const challenge = newId();
  ctx.state.captchaChallenges.add(challenge);
  sendPage(ctx, status, "Log in with human verification", loginForm("/captcha-login", next, error, captchaFields(challenge)), {
    script: CAPTCHA_SCRIPT,
  });
}

function createSession(ctx: Context, email: string): string {
  const id = newId(24);
  ctx.state.sessions.set(id, { email, createdAt: new Date().toISOString() });
  ctx.state.counters.loginSuccess++;
  return cookie(SESSION_COOKIE, id, { httpOnly: true });
}

function deliverLoginCode(ctx: Context, email: string): string {
  const code = randomInt(0, 1_000_000).toString().padStart(6, "0");
  const messages = ctx.state.mailbox.get(email) ?? [];
  messages.push({
    id: newId(8),
    to: email,
    from: "no-reply@acme.test",
    subject: `Your ${SITE_NAME} login code`,
    body: `Your ${SITE_NAME} login code is ${code}. It can be used once.`,
    code,
    receivedAt: new Date().toISOString(),
  });
  ctx.state.mailbox.set(email, messages);
  return code;
}

/** Shared by /login and /captcha-login once the password form is posted. */
function completePasswordStep(
  ctx: Context,
  form: URLSearchParams,
  renderError: (status: number, next: string, error: string) => void,
): void {
  const next = safeLocalPath(form.get("next"), "/account");
  const account = findAccount(form.get("email") ?? "", form.get("password") ?? "");
  if (!account) {
    ctx.state.counters.loginFailure++;
    renderError(401, next, "Invalid e-mail or password.");
    return;
  }
  if (account.secondFactor === "none") {
    redirect(ctx, next, [createSession(ctx, account.email)]);
    return;
  }
  const pendingId = newId(24);
  const pending: PendingLogin = { email: account.email, method: account.secondFactor, next, attempts: 0 };
  if (account.secondFactor === "email") pending.code = deliverLoginCode(ctx, account.email);
  ctx.state.pendingLogins.set(pendingId, pending);
  redirect(ctx, "/login/verify", [cookie(PENDING_COOKIE, pendingId, { httpOnly: true })]);
}

function renderVerify(ctx: Context, status: number, pending: PendingLogin, error?: string): void {
  const hint =
    pending.method === "totp"
      ? `<p data-testid="verify-hint">Enter the 6-digit code from your authenticator app.</p>`
      : `<p data-testid="verify-hint">We sent a 6-digit code to <strong>${esc(pending.email)}</strong>. Open the <a href="/mailbox/${esc(pending.email)}" data-testid="mailbox-link" target="_blank" rel="noopener">mailbox</a> to read it.</p>`;
  sendPage(
    ctx,
    status,
    "Two-step verification",
    `${error ? `<p role="alert" data-testid="verify-error">${esc(error)}</p>` : ""}
${hint}
<form method="post" action="/login/verify" data-testid="verify-form" data-method="${esc(pending.method)}" aria-label="Two-step verification">
  <label for="code">Verification code</label>
  <input id="code" name="code" type="text" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" maxlength="6" required data-testid="verify-code">
  <div><button type="submit" data-testid="verify-submit">Verify</button></div>
</form>`,
  );
}

// ---------------------------------------------------------------------------
// Synthetic data
// ---------------------------------------------------------------------------

const FIRST_NAMES = ["Avery", "Blake", "Casey", "Devon", "Emery"];
const LAST_NAMES = ["Hart", "Ito", "Jensen", "Kovac", "Lund"];
const DEPARTMENTS = ["Finance", "Operations", "Support", "Research", "Logistics"];
const STATUSES = ["active", "pending", "suspended"];

export interface TableRow {
  id: string;
  name: string;
  email: string;
  department: string;
  amount: string;
  status: string;
  joined: string;
}

export function tableRows(): TableRow[] {
  const rows: TableRow[] = [];
  for (let index = 0; index < 25; index++) {
    const first = FIRST_NAMES[index % 5] ?? "Avery";
    const last = LAST_NAMES[Math.floor(index / 5) % 5] ?? "Hart";
    rows.push({
      id: `EMP-${String(1001 + index)}`,
      name: `${first} ${last}`,
      email: `${first}.${last}@acme.test`.toLowerCase(),
      department: DEPARTMENTS[(index * 3) % 5] ?? "Finance",
      amount: (1250 + index * 137.5).toFixed(2),
      status: STATUSES[index % 3] ?? "active",
      joined: `2024-${String((index % 12) + 1).padStart(2, "0")}-${String((index % 27) + 1).padStart(2, "0")}`,
    });
  }
  return rows;
}

function buildCsv(): string {
  const header = "id,name,email,department,amount,status,joined";
  const lines = tableRows().map((row) =>
    [row.id, row.name, row.email, row.department, row.amount, row.status, row.joined].join(","),
  );
  return [header, ...lines].join("\r\n") + "\r\n";
}

/** Builds a minimal single-page PDF with a correct cross-reference table. */
function buildPdf(lines: string[]): Buffer {
  const escapePdf = (text: string): string => text.replace(/[\\()]/g, "\\$&");
  const content = `BT /F1 14 Tf 72 720 Td 18 TL ${lines.map((line) => `(${escapePdf(line)}) Tj T*`).join(" ")} ET`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${Buffer.byteLength(content, "latin1")} >>\nstream\n${content}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let pdf = "%PDF-1.4\n";
  const offsets: number[] = [];
  objects.forEach((object, index) => {
    offsets.push(Buffer.byteLength(pdf, "latin1"));
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
  });
  const xrefOffset = Buffer.byteLength(pdf, "latin1");
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) pdf += `${String(offset).padStart(10, "0")} 00000 n \n`;
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return Buffer.from(pdf, "latin1");
}

function sendAttachment(ctx: Context, filename: string, contentType: string, body: Buffer | string): void {
  send(ctx, 200, body, {
    "Content-Type": contentType,
    "Content-Disposition": `attachment; filename="${filename}"`,
  });
}

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------

function summarizeState(state: TargetState): Record<string, unknown> {
  const mailbox: Record<string, number> = {};
  for (const [account, messages] of state.mailbox) mailbox[account] = messages.length;
  return {
    site: SITE_NAME,
    startedAt: state.startedAt,
    sessions: [...state.sessions.values()].map((session) => session.email),
    pendingLogins: state.pendingLogins.size,
    mailbox,
    submissions: state.submissions.length,
    uploads: state.uploads.length,
    webhooks: state.webhooks.length,
    popupTokens: state.popupTokens.length,
    counters: { ...state.counters },
  };
}

function decodeSegment(value: string): string {
  try {
    return decodeURIComponent(value).trim().toLowerCase();
  } catch {
    throw new HttpError(400, "Malformed path");
  }
}

async function route(ctx: Context): Promise<void> {
  const { method, path, state } = ctx;
  const key = `${method} ${path}`;

  switch (key) {
    case "GET /": {
      const items = INDEX_PAGES.map(
        (page) =>
          `<li><a href="${esc(page.href)}" data-testid="index-link" data-path="${esc(page.href)}">${esc(page.label)}</a> - ${esc(page.description)}</li>`,
      ).join("\n");
      sendPage(
        ctx,
        200,
        "Test target index",
        `<p>Synthetic pages for exercising browser automation. Every value shown here is fake.</p>
<nav aria-label="Test pages"><ul data-testid="index-list">${items}</ul></nav>`,
      );
      return;
    }

    // ----- login / logout / account -----
    case "GET /login":
      renderLogin(ctx, 200, safeLocalPath(ctx.url.searchParams.get("next"), "/account"));
      return;
    case "POST /login":
      completePasswordStep(ctx, await readForm(ctx.req), (status, next, error) => renderLogin(ctx, status, next, error));
      return;
    case "GET /login/verify": {
      const pending = state.pendingLogins.get(ctx.cookies[PENDING_COOKIE] ?? "");
      if (!pending) return redirect(ctx, "/login");
      renderVerify(ctx, 200, pending);
      return;
    }
    case "POST /login/verify": {
      const pendingId = ctx.cookies[PENDING_COOKIE] ?? "";
      const pending = state.pendingLogins.get(pendingId);
      if (!pending) return redirect(ctx, "/login");
      const code = ((await readForm(ctx.req)).get("code") ?? "").trim();
      const valid =
        pending.method === "totp"
          ? verifyTotp(TOTP_SECRET, code)
          : /^\d{6}$/.test(code) && pending.code !== undefined && safeEqual(code, pending.code);
      if (valid) {
        state.pendingLogins.delete(pendingId);
        redirect(ctx, pending.next, [createSession(ctx, pending.email), clearCookie(PENDING_COOKIE)]);
        return;
      }
      state.counters.loginFailure++;
      pending.attempts++;
      if (pending.attempts >= MAX_SECOND_FACTOR_ATTEMPTS) {
        state.pendingLogins.delete(pendingId);
        sendPage(
          ctx,
          401,
          "Log in",
          loginForm("/login", pending.next, "Too many incorrect codes. Please log in again."),
          { setCookies: [clearCookie(PENDING_COOKIE)] },
        );
        return;
      }
      renderVerify(ctx, 401, pending, "Incorrect verification code.");
      return;
    }
    case "GET /logout":
    case "POST /logout": {
      const id = ctx.cookies[SESSION_COOKIE];
      if (id) state.sessions.delete(id);
      redirect(ctx, "/login", [clearCookie(SESSION_COOKIE)]);
      return;
    }
    case "GET /account": {
      const session = currentSession(ctx);
      if (!session) return redirect(ctx, `/login?next=${encodeURIComponent(path + ctx.url.search)}`);
      sendPage(
        ctx,
        200,
        "Your account",
        `<p>Signed in as <strong data-testid="account-email">${esc(session.email)}</strong>.</p>
<p>Visits from this browser: <output id="visit-count" data-testid="visit-count" aria-live="polite">0</output></p>
<form method="post" action="/logout"><button type="submit" data-testid="logout-button">Log out</button></form>`,
        {
          script: `(function(){var key='acme.visits';var count=parseInt(localStorage.getItem(key)||'0',10)+1;localStorage.setItem(key,String(count));document.getElementById('visit-count').textContent=String(count);})();`,
        },
      );
      return;
    }

    // ----- captcha -----
    case "GET /captcha-login":
      renderCaptchaLogin(ctx, 200, safeLocalPath(ctx.url.searchParams.get("next"), "/account"));
      return;
    case "POST /captcha-login": {
      const form = await readForm(ctx.req);
      const token = form.get("captcha_token") ?? "";
      if (!token || !state.captchaTokens.delete(token)) {
        renderCaptchaLogin(ctx, 403, safeLocalPath(form.get("next"), "/account"), "Complete the human verification first.");
        return;
      }
      completePasswordStep(ctx, form, (status, next, error) => renderCaptchaLogin(ctx, status, next, error));
      return;
    }
    case "POST /api/captcha/solve": {
      let challenge = "";
      try {
        const parsed: unknown = JSON.parse((await readBody(ctx.req)).toString("utf8"));
        if (typeof parsed === "object" && parsed !== null && "challenge" in parsed && typeof parsed.challenge === "string") {
          challenge = parsed.challenge;
        }
      } catch {
        // handled below as an unknown challenge
      }
      if (!state.captchaChallenges.delete(challenge)) return sendJson(ctx, 400, { error: "unknown_challenge" });
      const token = newId();
      state.captchaTokens.add(token);
      state.counters.captchaSolved++;
      sendJson(ctx, 200, { token });
      return;
    }

    // ----- form -----
    case "GET /form":
      sendPage(
        ctx,
        200,
        "Service request form",
        `<form method="post" action="/form" data-testid="request-form" aria-label="Service request">
  <label for="full_name">Full name</label>
  <input id="full_name" name="full_name" type="text" required data-testid="form-full-name">
  <label for="plan">Plan</label>
  <select id="plan" name="plan" data-testid="form-plan">
    <option value="basic">Basic</option>
    <option value="pro">Pro</option>
    <option value="enterprise">Enterprise</option>
  </select>
  <label for="newsletter" style="font-weight:400"><input id="newsletter" name="newsletter" type="checkbox" value="yes" data-testid="form-newsletter"> Subscribe to the newsletter</label>
  <fieldset data-testid="form-contact">
    <legend>Preferred contact method</legend>
    <label for="contact_email"><input id="contact_email" name="contact_method" type="radio" value="email" checked data-testid="form-contact-email"> E-mail</label>
    <label for="contact_phone"><input id="contact_phone" name="contact_method" type="radio" value="phone" data-testid="form-contact-phone"> Phone</label>
  </fieldset>
  <label for="notes">Notes</label>
  <textarea id="notes" name="notes" rows="4" data-testid="form-notes"></textarea>
  <label for="start_date">Start date</label>
  <input id="start_date" name="start_date" type="date" data-testid="form-start-date">
  <div><button type="submit" data-testid="form-submit">Send request</button></div>
</form>`,
      );
      return;
    case "POST /form": {
      const form = await readForm(ctx.req);
      const submission: Submission = {
        id: `SUB-${String(state.submissions.length + 1).padStart(4, "0")}`,
        fullName: form.get("full_name") ?? "",
        plan: form.get("plan") ?? "",
        newsletter: form.get("newsletter") === "yes",
        contactMethod: form.get("contact_method") ?? "",
        notes: form.get("notes") ?? "",
        startDate: form.get("start_date") ?? "",
        receivedAt: new Date().toISOString(),
      };
      state.submissions.push(submission);
      sendPage(
        ctx,
        200,
        "Request received",
        `<p role="status" data-testid="form-confirmation">Thank you. Your request <strong data-testid="submission-id">${esc(submission.id)}</strong> was received.</p>
<dl data-testid="submission-summary">
  <dt>Full name</dt><dd data-testid="summary-full-name">${esc(submission.fullName)}</dd>
  <dt>Plan</dt><dd data-testid="summary-plan">${esc(submission.plan)}</dd>
  <dt>Newsletter</dt><dd data-testid="summary-newsletter">${submission.newsletter ? "yes" : "no"}</dd>
  <dt>Contact method</dt><dd data-testid="summary-contact-method">${esc(submission.contactMethod)}</dd>
  <dt>Notes</dt><dd data-testid="summary-notes">${esc(submission.notes)}</dd>
  <dt>Start date</dt><dd data-testid="summary-start-date">${esc(submission.startDate)}</dd>
</dl>
<p><a href="/form" data-testid="form-again">Send another request</a></p>`,
      );
      return;
    }
    case "GET /api/submissions":
      sendJson(ctx, 200, { submissions: state.submissions });
      return;

    // ----- upload -----
    case "GET /upload":
      sendPage(
        ctx,
        200,
        "Upload a file",
        `<form method="post" action="/upload" enctype="multipart/form-data" data-testid="upload-form" aria-label="Upload a file">
  <label for="file">File</label>
  <input id="file" name="file" type="file" required data-testid="upload-input">
  <div><button type="submit" data-testid="upload-submit">Upload</button></div>
</form>`,
      );
      return;
    case "POST /upload": {
      const boundary = getBoundary(ctx.req.headers["content-type"]);
      if (!boundary) throw new HttpError(400, "Expected multipart/form-data");
      const parts = parseMultipart(await readBody(ctx.req), boundary).filter((part) => part.filename !== undefined && part.filename !== "");
      if (parts.length === 0) {
        sendPage(ctx, 400, "Upload a file", `<p role="alert" data-testid="upload-error">No file was received.</p><p><a href="/upload">Try again</a></p>`);
        return;
      }
      const records = parts.map((part): UploadRecord => {
        const record: UploadRecord = {
          id: `UPL-${String(state.uploads.length + 1).padStart(4, "0")}`,
          fieldName: part.name,
          filename: part.filename ?? "",
          contentType: part.contentType ?? "application/octet-stream",
          size: part.data.length,
          sha256: sha256Hex(part.data),
          receivedAt: new Date().toISOString(),
        };
        state.uploads.push(record);
        return record;
      });
      const rows = records
        .map(
          (record) => `<tr data-testid="upload-result" data-upload-id="${esc(record.id)}">
  <td data-testid="upload-name">${esc(record.filename)}</td>
  <td data-testid="upload-size">${record.size}</td>
  <td><code data-testid="upload-sha256">${record.sha256}</code></td>
</tr>`,
        )
        .join("\n");
      sendPage(
        ctx,
        200,
        "Upload complete",
        `<p role="status" data-testid="upload-confirmation">Received ${records.length} file${records.length === 1 ? "" : "s"}.</p>
<table data-testid="upload-table"><caption>Uploaded files</caption>
<thead><tr><th scope="col">Name</th><th scope="col">Size (bytes)</th><th scope="col">SHA-256</th></tr></thead>
<tbody>${rows}</tbody></table>
<p><a href="/upload" data-testid="upload-again">Upload another file</a></p>`,
      );
      return;
    }
    case "GET /api/uploads":
      sendJson(ctx, 200, { uploads: state.uploads });
      return;

    // ----- downloads -----
    case "GET /downloads":
      sendPage(
        ctx,
        200,
        "Downloads",
        `<ul data-testid="download-list">
  <li><a href="/downloads/report.csv" data-testid="download-csv">Download report.csv</a></li>
  <li><a href="/downloads/invoice.pdf" data-testid="download-pdf">Download invoice.pdf</a></li>
</ul>
<button type="button" id="delayed-download" data-testid="download-delayed">Start delayed download</button>
<p id="delayed-status" data-testid="download-delayed-status" role="status" aria-live="polite">Idle.</p>
<p>The delayed download (<code>delayed-export.json</code>) starts one second after the button is pressed. Open <a href="/downloads?auto=1" data-testid="download-auto-link">/downloads?auto=1</a> to start it automatically on page load.</p>`,
        {
          script: `(function(){
  var button=document.getElementById('delayed-download');
  var status=document.getElementById('delayed-status');
  function start(){
    button.disabled=true;
    status.textContent='Download starts in 1 second...';
    setTimeout(function(){
      var link=document.createElement('a');
      link.href='/downloads/delayed-export.json';
      link.download='delayed-export.json';
      document.body.appendChild(link);
      link.click();
      link.remove();
      button.disabled=false;
      status.textContent='Download started.';
    },1000);
  }
  button.addEventListener('click',start);
  if(new URLSearchParams(location.search).get('auto')==='1'){start();}
})();`,
        },
      );
      return;
    case "GET /downloads/report.csv":
      sendAttachment(ctx, "report.csv", "text/csv; charset=utf-8", buildCsv());
      return;
    case "GET /downloads/invoice.pdf": {
      const now = new Date().toISOString();
      sendAttachment(
        ctx,
        "invoice.pdf",
        "application/pdf",
        buildPdf([`${SITE_NAME} - Invoice INV-2024-0042`, "Bill to: Demo Customer (synthetic)", "Total due: 1,234.56", `Generated: ${now}`]),
      );
      return;
    }
    case "GET /downloads/delayed-export.json":
      sendAttachment(
        ctx,
        "delayed-export.json",
        "application/json; charset=utf-8",
        JSON.stringify({ site: SITE_NAME, kind: "delayed-export", generatedAt: new Date().toISOString(), rows: tableRows().slice(0, 5) }, null, 2),
      );
      return;

    // ----- popup -----
    case "GET /popup": {
      const token = `POPUP-${newId(6).toUpperCase()}`;
      state.popupTokens.push(token);
      const childUrl = `/popup/child?token=${encodeURIComponent(token)}`;
      sendPage(
        ctx,
        200,
        "Popups and new tabs",
        `<p>Expected token: <code data-testid="popup-expected-token">${esc(token)}</code></p>
<button type="button" id="open-popup" data-testid="popup-open-button" data-url="${esc(childUrl)}&amp;via=window-open">Open popup window</button>
<p><a href="${esc(childUrl)}&amp;via=target-blank" target="_blank" data-testid="popup-blank-link">Open in a new tab</a></p>`,
        {
          script: `document.getElementById('open-popup').addEventListener('click',function(event){window.open(event.currentTarget.dataset.url,'acme-popup','width=520,height=420');});`,
        },
      );
      return;
    }
    case "GET /popup/child": {
      const token = ctx.url.searchParams.get("token") ?? "";
      const known = state.popupTokens.includes(token);
      sendPage(
        ctx,
        known ? 200 : 404,
        "Popup page",
        `<p>Token: <code data-testid="popup-token">${esc(token)}</code></p>
<p>Token status: <span data-testid="popup-token-status">${known ? "valid" : "unknown"}</span></p>
<p>Opened via: <span data-testid="popup-via">${esc(ctx.url.searchParams.get("via") ?? "direct")}</span></p>
<p>Has opener: <output id="has-opener" data-testid="popup-has-opener">unknown</output></p>`,
        { script: `document.getElementById('has-opener').textContent=window.opener?'yes':'no';` },
      );
      return;
    }

    // ----- cookie banner fallback -----
    case "POST /cookie-consent": {
      const form = await readForm(ctx.req);
      const choice = form.get("choice") === "accepted" ? "accepted" : "rejected";
      redirect(ctx, safeLocalPath(form.get("return"), "/"), [cookie(COOKIE_PREF_COOKIE, choice, { maxAge: 31_536_000 })]);
      return;
    }

    // ----- misc pages -----
    case "GET /slow": {
      const requested = Number(ctx.url.searchParams.get("ms") ?? "1000");
      const ms = Number.isFinite(requested) ? Math.min(Math.max(Math.trunc(requested), 0), MAX_SLOW_MS) : 1000;
      await sleep(ctx, ms);
      if (ctx.res.destroyed) return;
      sendPage(ctx, 200, "Slow response", `<p data-testid="slow-result">This response was delayed by <span data-testid="slow-ms">${ms}</span> ms.</p>`);
      return;
    }
    case "GET /flaky": {
      const buttonId = `btn-${newId(5)}`;
      sendPage(
        ctx,
        200,
        "Flaky selector",
        `<p>The button below gets a new <code>id</code> on every page load. Its visible text stays the same.</p>
<p>Current id: <code data-testid="flaky-current-id">${buttonId}</code></p>
<button type="button" id="${buttonId}" class="order-button">Confirm order</button>
<p id="flaky-status" data-testid="flaky-status" role="status" aria-live="polite">Order not confirmed.</p>`,
        {
          script: `document.getElementById('${buttonId}').addEventListener('click',function(){document.getElementById('flaky-status').textContent='Order confirmed.';});`,
        },
      );
      return;
    }
    case "GET /console":
      sendPage(
        ctx,
        200,
        "Console and network activity",
        `<p>This page writes to the console and calls <code>/api/ping</code>.</p>
<p>Ping result: <output id="ping-result" data-testid="ping-result" aria-live="polite">pending</output></p>
<button type="button" id="emit-again" data-testid="console-emit">Emit again</button>`,
        {
          script: `(function(){
  function emit(){
    console.log('acme: log message');
    console.warn('acme: warning message');
    console.error('acme: error message');
    fetch('/api/ping').then(function(response){return response.json();}).then(function(data){
      document.getElementById('ping-result').textContent='pong '+data.count;
      console.log('acme: ping ok',data.count);
    }).catch(function(error){
      document.getElementById('ping-result').textContent='failed';
      console.error('acme: ping failed',String(error));
    });
  }
  document.getElementById('emit-again').addEventListener('click',emit);
  emit();
})();`,
        },
      );
      return;
    case "GET /api/ping":
      state.counters.pings++;
      sendJson(ctx, 200, { pong: true, count: state.counters.pings, time: new Date().toISOString() });
      return;
    case "GET /table": {
      const rows = tableRows()
        .map(
          (row) => `<tr data-testid="table-row" data-row-id="${row.id}">
  <th scope="row" data-col="id">${row.id}</th><td data-col="name">${esc(row.name)}</td><td data-col="email">${esc(row.email)}</td><td data-col="department">${row.department}</td><td data-col="amount">${row.amount}</td><td data-col="status">${row.status}</td><td data-col="joined">${row.joined}</td>
</tr>`,
        )
        .join("\n");
      sendPage(
        ctx,
        200,
        "Employee table",
        `<table data-testid="data-table"><caption>Synthetic employee records (25 rows)</caption>
<thead><tr><th scope="col">ID</th><th scope="col">Name</th><th scope="col">E-mail</th><th scope="col">Department</th><th scope="col">Amount</th><th scope="col">Status</th><th scope="col">Joined</th></tr></thead>
<tbody>${rows}</tbody></table>`,
      );
      return;
    }
    case "GET /api/table":
      sendJson(ctx, 200, { rows: tableRows() });
      return;

    // ----- webhook sink -----
    case "POST /webhook-sink": {
      const body = await readBody(ctx.req);
      const headers: Record<string, string> = {};
      for (const [name, value] of Object.entries(ctx.req.headers)) {
        if (value !== undefined) headers[name] = Array.isArray(value) ? value.join(", ") : value;
      }
      const delivery: WebhookDelivery = {
        id: `WHK-${String(state.webhooks.length + 1).padStart(4, "0")}`,
        method,
        path,
        query: ctx.url.search,
        headers,
        body: body.toString("utf8"),
        bodyBase64: body.toString("base64"),
        size: body.length,
        receivedAt: new Date().toISOString(),
      };
      state.webhooks.push(delivery);
      sendJson(ctx, 200, { ok: true, id: delivery.id, received: state.webhooks.length });
      return;
    }
    case "GET /webhook-sink": {
      const items = state.webhooks
        .map(
          (delivery) => `<li data-testid="webhook-delivery" data-delivery-id="${delivery.id}">
  <strong>${delivery.id}</strong> at ${esc(delivery.receivedAt)} (${delivery.size} bytes, ${esc(delivery.headers["content-type"] ?? "no content type")})
  <pre data-testid="webhook-body">${esc(delivery.body)}</pre>
</li>`,
        )
        .join("\n");
      sendPage(
        ctx,
        200,
        "Webhook sink",
        `<p><span data-testid="webhook-count">${state.webhooks.length}</span> deliveries recorded. POST anything to <code>/webhook-sink</code>; read it back from <code>/api/webhook-sink</code>.</p>
<ol data-testid="webhook-list">${items}</ol>`,
      );
      return;
    }
    case "GET /api/webhook-sink":
      sendJson(ctx, 200, { deliveries: state.webhooks });
      return;
    case "DELETE /api/webhook-sink":
    case "DELETE /webhook-sink": {
      const cleared = state.webhooks.length;
      state.webhooks.length = 0;
      sendJson(ctx, 200, { ok: true, cleared });
      return;
    }

    // ----- state -----
    case "GET /api/state":
      sendJson(ctx, 200, summarizeState(state));
      return;
    case "POST /api/reset":
      resetState(state);
      sendJson(ctx, 200, { ok: true, state: summarizeState(state) });
      return;
    case "GET /favicon.ico":
      send(ctx, 204, "", {});
      return;
  }

  // ----- mailbox (parameterized) -----
  if (method === "GET" && path.startsWith("/api/mailbox/")) {
    const account = decodeSegment(path.slice("/api/mailbox/".length));
    sendJson(ctx, 200, { account, messages: state.mailbox.get(account) ?? [] });
    return;
  }
  if (method === "GET" && path.startsWith("/mailbox/")) {
    const account = decodeSegment(path.slice("/mailbox/".length));
    const messages = state.mailbox.get(account) ?? [];
    const items = [...messages]
      .reverse()
      .map(
        (message) => `<li data-testid="mail-message" data-message-id="${esc(message.id)}">
  <article aria-label="${esc(message.subject)}">
    <h2 data-testid="mail-subject">${esc(message.subject)}</h2>
    <p>From <span data-testid="mail-from">${esc(message.from)}</span> at <time datetime="${esc(message.receivedAt)}">${esc(message.receivedAt)}</time></p>
    <p data-testid="mail-body">${esc(message.body)}</p>
    <p>Code: <code data-testid="mail-code">${esc(message.code)}</code></p>
  </article>
</li>`,
      )
      .join("\n");
    sendPage(
      ctx,
      200,
      `Mailbox for ${account}`,
      `<p><span data-testid="mail-count">${messages.length}</span> message${messages.length === 1 ? "" : "s"} (newest first).</p>
${messages.length === 0 ? `<p data-testid="mail-empty">No messages yet.</p>` : `<ul data-testid="mail-list">${items}</ul>`}`,
    );
    return;
  }

  if (path.startsWith("/api/")) {
    sendJson(ctx, 404, { error: "not_found", path });
    return;
  }
  sendPage(ctx, 404, "Page not found", `<p data-testid="not-found">No page at <code>${esc(path)}</code>. Go back to the <a href="/">index</a>.</p>`);
}

// ---------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------

/** Starts the Acme Portal test target on 127.0.0.1. */
export async function startTargetApp(options: TargetAppOptions = {}): Promise<TargetApp> {
  const state = createState();
  const timers = new Set<NodeJS.Timeout>();

  const server = createServer((req, res) => {
    state.counters.requests++;
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const ctx: Context = {
      req,
      res,
      url,
      method: (req.method ?? "GET").toUpperCase(),
      path: url.pathname.length > 1 && url.pathname.endsWith("/") ? url.pathname.slice(0, -1) : url.pathname,
      cookies: parseCookies(req.headers.cookie),
      state,
      timers,
    };
    route(ctx).catch((error: unknown) => {
      if (res.headersSent || res.destroyed) {
        res.destroy();
        return;
      }
      const status = error instanceof HttpError ? error.status : 500;
      const message = error instanceof HttpError ? error.message : "Internal server error";
      if (ctx.path.startsWith("/api/")) sendJson(ctx, status, { error: message });
      else send(ctx, status, message, { "Content-Type": "text/plain; charset=utf-8", Connection: "close" });
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });

  const { port } = server.address() as AddressInfo;
  let closing: Promise<void> | undefined;

  return {
    url: `http://127.0.0.1:${port}`,
    port,
    state,
    close(): Promise<void> {
      closing ??= new Promise<void>((resolve, reject) => {
        for (const timer of timers) clearTimeout(timer);
        timers.clear();
        server.close((error) => (error ? reject(error) : resolve()));
        server.closeAllConnections();
      });
      return closing;
    },
  };
}
