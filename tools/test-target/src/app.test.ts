import { createHash } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  DEMO_EMAIL,
  DEMO_PASSWORD,
  MAIL_EMAIL,
  MAIL_PASSWORD,
  PENDING_COOKIE,
  SESSION_COOKIE,
  startTargetApp,
  totp,
  TOTP_EMAIL,
  TOTP_PASSWORD,
  TOTP_SECRET,
  type MailMessage,
  type TargetApp,
} from "./index.js";

let app: TargetApp;

beforeAll(async () => {
  app = await startTargetApp({ port: 0 });
});

afterAll(async () => {
  await app.close();
});

beforeEach(async () => {
  await fetch(`${app.url}/api/reset`, { method: "POST" });
});

/** Tiny cookie jar so multi-step flows can be driven with plain fetch. */
class Client {
  private readonly jar = new Map<string, string>();

  cookie(name: string): string | undefined {
    return this.jar.get(name);
  }

  async request(path: string, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    if (this.jar.size > 0) {
      headers.set("cookie", [...this.jar].map(([name, value]) => `${name}=${value}`).join("; "));
    }
    const response = await fetch(`${app.url}${path}`, { ...init, headers, redirect: "manual" });
    for (const line of response.headers.getSetCookie()) {
      const [pair = ""] = line.split(";");
      const eq = pair.indexOf("=");
      const name = pair.slice(0, eq).trim();
      const value = pair.slice(eq + 1).trim();
      if (value === "" || /max-age=0/i.test(line)) this.jar.delete(name);
      else this.jar.set(name, value);
    }
    return response;
  }

  postForm(path: string, fields: Record<string, string>): Promise<Response> {
    return this.request(path, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(fields).toString(),
    });
  }
}

function wrongCode(valid: string[]): string {
  for (let candidate = 0; candidate < 10; candidate++) {
    const code = String(candidate).repeat(6);
    if (!valid.includes(code)) return code;
  }
  throw new Error("unreachable");
}

describe("totp()", () => {
  it("matches the RFC 6238 SHA-1 test vectors (truncated to 6 digits)", () => {
    const secret = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ"; // "12345678901234567890"
    expect(totp(secret, 59_000)).toBe("287082");
    expect(totp(secret, 1_111_111_109_000)).toBe("081804");
    expect(totp(secret, 1_234_567_890_000)).toBe("005924");
    expect(totp(secret, 59_000, { digits: 8 })).toBe("94287082");
  });
});

describe("server", () => {
  it("binds to loopback on a random port and serves the index", async () => {
    expect(app.port).toBeGreaterThan(0);
    expect(app.url).toBe(`http://127.0.0.1:${app.port}`);
    const response = await fetch(`${app.url}/`);
    const html = await response.text();
    expect(response.status).toBe(200);
    for (const path of ["/login", "/account", "/captcha-login", "/form", "/upload", "/downloads", "/popup", "/flaky", "/console", "/table", "/webhook-sink"]) {
      expect(html).toContain(`href="${path}"`);
    }
    expect(html).toContain('data-testid="cookie-banner"');
  });

  it("hides the cookie banner once a preference is stored", async () => {
    const client = new Client();
    const consent = await client.postForm("/cookie-consent", { choice: "rejected", return: "/table" });
    expect(consent.status).toBe(303);
    expect(consent.headers.get("location")).toBe("/table");
    const html = await (await client.request("/table")).text();
    expect(html).not.toContain('data-testid="cookie-banner"');
    expect(html.match(/data-testid="table-row"/g)).toHaveLength(25);
  });
});

describe("password login", () => {
  it("rejects wrong credentials", async () => {
    const client = new Client();
    const response = await client.postForm("/login", { email: DEMO_EMAIL, password: "wrong-password" });
    expect(response.status).toBe(401);
    expect(await response.text()).toContain('data-testid="login-error"');
    expect(client.cookie(SESSION_COOKIE)).toBeUndefined();
    expect(app.state.counters.loginFailure).toBe(1);
  });

  it("logs in, sets an HttpOnly session cookie and shows the account", async () => {
    const client = new Client();
    const response = await client.postForm("/login", { email: DEMO_EMAIL, password: DEMO_PASSWORD });
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("/account");
    const setCookie = response.headers.getSetCookie().find((line) => line.startsWith(`${SESSION_COOKIE}=`));
    expect(setCookie).toMatch(/HttpOnly/i);

    const account = await client.request("/account");
    expect(account.status).toBe(200);
    const html = await account.text();
    expect(html).toContain(`data-testid="account-email">${DEMO_EMAIL}<`);
    expect(html).toContain('data-testid="visit-count"');
    expect(html).toContain("localStorage");
  });

  it("protects /account and honours ?next= after login", async () => {
    const client = new Client();
    const blocked = await client.request("/account");
    expect(blocked.status).toBe(303);
    expect(blocked.headers.get("location")).toBe("/login?next=%2Faccount");

    const response = await client.postForm("/login", { email: DEMO_EMAIL, password: DEMO_PASSWORD, next: "/table" });
    expect(response.headers.get("location")).toBe("/table");

    const external = await new Client().postForm("/login", { email: DEMO_EMAIL, password: DEMO_PASSWORD, next: "//evil.test/" });
    expect(external.headers.get("location")).toBe("/account");
  });

  it("logs out", async () => {
    const client = new Client();
    await client.postForm("/login", { email: DEMO_EMAIL, password: DEMO_PASSWORD });
    const logout = await client.request("/logout");
    expect(logout.status).toBe(303);
    expect(client.cookie(SESSION_COOKIE)).toBeUndefined();
    expect((await client.request("/account")).status).toBe(303);
    expect(app.state.sessions.size).toBe(0);
  });
});

describe("TOTP second factor", () => {
  async function passwordStep(): Promise<Client> {
    const client = new Client();
    const response = await client.postForm("/login", { email: TOTP_EMAIL, password: TOTP_PASSWORD });
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("/login/verify");
    expect(client.cookie(SESSION_COOKIE)).toBeUndefined();
    expect(client.cookie(PENDING_COOKIE)).toBeDefined();
    return client;
  }

  it("does not grant a session before the code is verified", async () => {
    const client = await passwordStep();
    expect((await client.request("/account")).status).toBe(303);
    const verify = await client.request("/login/verify");
    expect(await verify.text()).toContain('data-method="totp"');
  });

  it("accepts the right code", async () => {
    const client = await passwordStep();
    const response = await client.postForm("/login/verify", { code: totp(TOTP_SECRET) });
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("/account");
    const account = await client.request("/account");
    expect(await account.text()).toContain(TOTP_EMAIL);
  });

  it("rejects a wrong code", async () => {
    const client = await passwordStep();
    const now = Date.now();
    const valid = [-60_000, -30_000, 0, 30_000, 60_000].map((drift) => totp(TOTP_SECRET, now + drift));
    const response = await client.postForm("/login/verify", { code: wrongCode(valid) });
    expect(response.status).toBe(401);
    expect(await response.text()).toContain('data-testid="verify-error"');
    expect((await client.request("/account")).status).toBe(303);
  });
});

describe("e-mail code second factor", () => {
  it("delivers a code to the simulated mailbox and accepts it once", async () => {
    const client = new Client();
    const empty = (await (await fetch(`${app.url}/api/mailbox/${MAIL_EMAIL}`)).json()) as { messages: MailMessage[] };
    expect(empty.messages).toHaveLength(0);

    const login = await client.postForm("/login", { email: MAIL_EMAIL, password: MAIL_PASSWORD });
    expect(login.headers.get("location")).toBe("/login/verify");

    const mailbox = (await (await fetch(`${app.url}/api/mailbox/${encodeURIComponent(MAIL_EMAIL)}`)).json()) as {
      account: string;
      messages: MailMessage[];
    };
    expect(mailbox.account).toBe(MAIL_EMAIL);
    expect(mailbox.messages).toHaveLength(1);
    const code = mailbox.messages[0]?.code ?? "";
    expect(code).toMatch(/^\d{6}$/);
    expect(mailbox.messages[0]?.body).toContain(code);

    const html = await (await fetch(`${app.url}/mailbox/${MAIL_EMAIL}`)).text();
    expect(html).toContain(`data-testid="mail-code">${code}<`);

    const wrong = await client.postForm("/login/verify", { code: wrongCode([code]) });
    expect(wrong.status).toBe(401);

    const verified = await client.postForm("/login/verify", { code });
    expect(verified.status).toBe(303);
    expect(await (await client.request("/account")).text()).toContain(MAIL_EMAIL);

    // The pending login is consumed: the code cannot be replayed.
    const replay = await client.postForm("/login/verify", { code });
    expect(replay.headers.get("location")).toBe("/login");
  });
});

describe("captcha login", () => {
  it("refuses to log in without a solved challenge", async () => {
    const client = new Client();
    const page = await (await client.request("/captcha-login")).text();
    expect(page).toContain('data-testid="captcha-checkbox" disabled');
    expect(page).toContain("isTrusted");
    const response = await client.postForm("/captcha-login", { email: DEMO_EMAIL, password: DEMO_PASSWORD, captcha_token: "" });
    expect(response.status).toBe(403);
    expect(client.cookie(SESSION_COOKIE)).toBeUndefined();
  });

  it("logs in with a single-use token issued for the page challenge", async () => {
    const client = new Client();
    const page = await (await client.request("/captcha-login")).text();
    const challenge = /data-challenge="([0-9a-f]+)"/.exec(page)?.[1] ?? "";
    const solve = await client.request("/api/captcha/solve", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ challenge }),
    });
    const { token } = (await solve.json()) as { token: string };
    expect(token).toMatch(/^[0-9a-f]+$/);

    const again = await client.request("/api/captcha/solve", { method: "POST", body: JSON.stringify({ challenge }) });
    expect(again.status).toBe(400);

    const login = await client.postForm("/captcha-login", { email: DEMO_EMAIL, password: DEMO_PASSWORD, captcha_token: token });
    expect(login.status).toBe(303);
    expect(client.cookie(SESSION_COOKIE)).toBeDefined();

    const reuse = await new Client().postForm("/captcha-login", { email: DEMO_EMAIL, password: DEMO_PASSWORD, captcha_token: token });
    expect(reuse.status).toBe(403);
  });
});

describe("form submissions", () => {
  it("confirms the submission and lists it through the API", async () => {
    const client = new Client();
    const response = await client.postForm("/form", {
      full_name: "Jordan <Example>",
      plan: "pro",
      newsletter: "yes",
      contact_method: "phone",
      notes: "Line one\nLine two",
      start_date: "2025-03-14",
    });
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain('data-testid="form-confirmation"');
    expect(html).toContain("Jordan &lt;Example&gt;");
    expect(html).not.toContain("<Example>");

    const { submissions } = (await (await fetch(`${app.url}/api/submissions`)).json()) as {
      submissions: Array<Record<string, unknown>>;
    };
    expect(submissions).toHaveLength(1);
    expect(submissions[0]).toMatchObject({
      id: "SUB-0001",
      fullName: "Jordan <Example>",
      plan: "pro",
      newsletter: true,
      contactMethod: "phone",
      notes: "Line one\nLine two",
      startDate: "2025-03-14",
    });
  });
});

describe("uploads", () => {
  it("reports name, size and SHA-256 of a binary upload", async () => {
    const bytes = new Uint8Array(4096);
    for (let index = 0; index < bytes.length; index++) bytes[index] = (index * 31 + 7) % 256;
    // Include CRLF and dashes to make sure the parser only splits on the boundary.
    bytes.set(Buffer.from("\r\n--not-a-boundary\r\n"), 100);
    const expectedHash = createHash("sha256").update(bytes).digest("hex");

    const form = new FormData();
    form.append("description", "ignored text field");
    form.append("file", new Blob([bytes], { type: "application/octet-stream" }), "sample data.bin");
    const response = await fetch(`${app.url}/upload`, { method: "POST", body: form });
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain('data-testid="upload-name">sample data.bin<');
    expect(html).toContain('data-testid="upload-size">4096<');
    expect(html).toContain(expectedHash);

    const { uploads } = (await (await fetch(`${app.url}/api/uploads`)).json()) as { uploads: Array<Record<string, unknown>> };
    expect(uploads).toHaveLength(1);
    expect(uploads[0]).toMatchObject({ filename: "sample data.bin", size: 4096, sha256: expectedHash, fieldName: "file" });
  });

  it("rejects a post without a file", async () => {
    const form = new FormData();
    form.append("description", "no file here");
    const response = await fetch(`${app.url}/upload`, { method: "POST", body: form });
    expect(response.status).toBe(400);
  });
});

describe("downloads", () => {
  it("serves report.csv as an attachment", async () => {
    const response = await fetch(`${app.url}/downloads/report.csv`);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/csv; charset=utf-8");
    expect(response.headers.get("content-disposition")).toBe('attachment; filename="report.csv"');
    const lines = (await response.text()).trim().split("\r\n");
    expect(lines[0]).toBe("id,name,email,department,amount,status,joined");
    expect(lines).toHaveLength(26);
  });

  it("serves invoice.pdf as an attachment", async () => {
    const response = await fetch(`${app.url}/downloads/invoice.pdf`);
    expect(response.headers.get("content-type")).toBe("application/pdf");
    expect(response.headers.get("content-disposition")).toBe('attachment; filename="invoice.pdf"');
    const body = Buffer.from(await response.arrayBuffer());
    expect(Number(response.headers.get("content-length"))).toBe(body.length);
    expect(body.subarray(0, 5).toString("latin1")).toBe("%PDF-");
    const text = body.toString("latin1");
    expect(text.trimEnd().endsWith("%%EOF")).toBe(true);
    const xrefOffset = Number(/startxref\n(\d+)/.exec(text)?.[1]);
    expect(text.slice(xrefOffset, xrefOffset + 4)).toBe("xref");
  });

  it("serves the delayed download target and links everything from the page", async () => {
    const page = await (await fetch(`${app.url}/downloads`)).text();
    expect(page).toContain('data-testid="download-csv"');
    expect(page).toContain('data-testid="download-pdf"');
    expect(page).toContain('data-testid="download-delayed"');
    expect(page).toContain("},1000)");
    const response = await fetch(`${app.url}/downloads/delayed-export.json`);
    expect(response.headers.get("content-disposition")).toBe('attachment; filename="delayed-export.json"');
  });
});

describe("webhook sink", () => {
  it("records, lists and clears deliveries", async () => {
    const payload = JSON.stringify({ event: "task.completed", id: 42 });
    const post = await fetch(`${app.url}/webhook-sink?source=test`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-acme-signature": "sha256=abc123" },
      body: payload,
    });
    expect(post.status).toBe(200);
    await fetch(`${app.url}/webhook-sink`, { method: "POST", body: "plain text" });

    const { deliveries } = (await (await fetch(`${app.url}/api/webhook-sink`)).json()) as {
      deliveries: Array<{ body: string; bodyBase64: string; query: string; headers: Record<string, string> }>;
    };
    expect(deliveries).toHaveLength(2);
    expect(deliveries[0]?.body).toBe(payload);
    expect(Buffer.from(deliveries[0]?.bodyBase64 ?? "", "base64").toString("utf8")).toBe(payload);
    expect(deliveries[0]?.query).toBe("?source=test");
    expect(deliveries[0]?.headers["x-acme-signature"]).toBe("sha256=abc123");
    expect(deliveries[0]?.headers["content-type"]).toBe("application/json");
    expect(deliveries[1]?.body).toBe("plain text");

    const cleared = await fetch(`${app.url}/api/webhook-sink`, { method: "DELETE" });
    expect(await cleared.json()).toMatchObject({ ok: true, cleared: 2 });
    const after = (await (await fetch(`${app.url}/api/webhook-sink`)).json()) as { deliveries: unknown[] };
    expect(after.deliveries).toHaveLength(0);
  });
});

describe("misc pages", () => {
  it("delays /slow by the requested time", async () => {
    const started = Date.now();
    const response = await fetch(`${app.url}/slow?ms=150`);
    expect(response.status).toBe(200);
    expect(Date.now() - started).toBeGreaterThanOrEqual(140);
    expect(await response.text()).toContain('data-testid="slow-ms">150<');
  });

  it("changes the /flaky button id on every load while keeping its text", async () => {
    const ids = new Set<string>();
    for (let attempt = 0; attempt < 3; attempt++) {
      const html = await (await fetch(`${app.url}/flaky`)).text();
      const match = /<button type="button" id="(btn-[0-9a-f]+)"[^>]*>Confirm order<\/button>/.exec(html);
      expect(match).not.toBeNull();
      ids.add(match?.[1] ?? "");
    }
    expect(ids.size).toBe(3);
  });

  it("serves /console, /api/ping and the popup pages", async () => {
    const consolePage = await (await fetch(`${app.url}/console`)).text();
    for (const call of ["console.log(", "console.warn(", "console.error(", "fetch('/api/ping')"]) {
      expect(consolePage).toContain(call);
    }
    expect(await (await fetch(`${app.url}/api/ping`)).json()).toMatchObject({ pong: true, count: 1 });

    const popup = await (await fetch(`${app.url}/popup`)).text();
    const token = /data-testid="popup-expected-token">([^<]+)</.exec(popup)?.[1] ?? "";
    expect(token).toMatch(/^POPUP-[0-9A-F]+$/);
    expect(popup).toContain("window.open(");
    expect(popup).toContain('target="_blank"');
    const child = await fetch(`${app.url}/popup/child?token=${token}&via=window-open`);
    expect(child.status).toBe(200);
    expect(await child.text()).toContain(`data-testid="popup-token">${token}<`);
    expect((await fetch(`${app.url}/popup/child?token=POPUP-UNKNOWN`)).status).toBe(404);
  });

  it("returns 404 for unknown pages and API routes", async () => {
    expect((await fetch(`${app.url}/nope`)).status).toBe(404);
    const api = await fetch(`${app.url}/api/nope`);
    expect(api.status).toBe(404);
    expect(api.headers.get("content-type")).toContain("application/json");
  });
});

describe("state and reset", () => {
  it("summarizes state and clears everything on reset", async () => {
    const client = new Client();
    await client.postForm("/login", { email: DEMO_EMAIL, password: DEMO_PASSWORD });
    await client.postForm("/form", { full_name: "Reset Me", plan: "basic", contact_method: "email" });
    await fetch(`${app.url}/webhook-sink`, { method: "POST", body: "{}" });
    await new Client().postForm("/login", { email: MAIL_EMAIL, password: MAIL_PASSWORD });

    const before = (await (await fetch(`${app.url}/api/state`)).json()) as Record<string, unknown>;
    expect(before).toMatchObject({
      sessions: [DEMO_EMAIL],
      pendingLogins: 1,
      submissions: 1,
      webhooks: 1,
      mailbox: { [MAIL_EMAIL]: 1 },
    });
    expect(app.state.submissions).toHaveLength(1);

    const reset = await fetch(`${app.url}/api/reset`, { method: "POST" });
    expect(reset.status).toBe(200);

    const after = (await (await fetch(`${app.url}/api/state`)).json()) as Record<string, unknown>;
    expect(after).toMatchObject({ sessions: [], pendingLogins: 0, submissions: 0, uploads: 0, webhooks: 0, mailbox: {} });
    expect(app.state.sessions.size).toBe(0);
    expect((await client.request("/account")).status).toBe(303);
  });
});
