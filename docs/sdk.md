# SDKs

Two clients wrap the [REST API](api.md): one for TypeScript and one for Python. They cover the same resources and behave the same way for errors, retries and webhook signatures.

| | TypeScript | Python |
|---|---|---|
| Location | `packages/sdk-ts` | `sdks/python` |
| Package name | `@bonnie/sdk` | `bonnie` |
| Runtime | Node.js 24 or newer | Python 3.9 or newer |
| Dependencies | none | none (standard library only) |

Neither package is published to a registry in version 1. Use them from a clone of this repository.

## Configuration

Both clients read the same environment variables when no explicit value is given:

| Setting | Environment variable | Default |
|---|---|---|
| API key | `BONNIE_API_KEY` | none |
| Base URL | `BONNIE_BASE_URL` | `http://127.0.0.1:4780` |

Note that the SDKs read `BONNIE_BASE_URL`, while the command line client and the MCP servers read `BONNIE_API_URL`. The examples in `examples/` pass `BONNIE_API_URL` to the client explicitly.

Each request times out after 60 seconds and is retried up to 2 more times after a retryable failure. Both values can be changed for the client or for one call.

## TypeScript

### Set-up

The package is part of the pnpm workspace. Build it once:

```sh
pnpm install
pnpm -r build
```

A project inside the workspace depends on it with `"@bonnie/sdk": "workspace:*"`, as `examples/typescript` does.

### A session with Playwright

```ts
import { Bonnie } from '@bonnie/sdk';
import { chromium } from 'playwright-core';

const bonnie = new Bonnie({ apiKey: process.env.BONNIE_API_KEY });

const session = await bonnie.sessions.create({
  session: { tags: ['docs-example'] },
  browser: { headless: { active: true } },
});
console.log(`Watch it at ${session.live_view_url}`);

try {
  // The CDP URL carries a session token, so the API key stays in this process.
  const browser = await chromium.connectOverCDP(session.cdp_url);
  const context = browser.contexts()[0] ?? (await browser.newContext());
  const page = context.pages()[0] ?? (await context.newPage());
  await page.goto('https://example.com');
  console.log(await page.title());
  await browser.close(); // disconnects only; the session keeps running
} finally {
  await bonnie.sessions.delete(session.id);
}
```

### Resources

The client groups routes by resource: `sessions`, `profiles`, `tools`, `tasks`, `applications`, `identities`, `webhooks`, `events`, `batchSessions`, `volumes`, `extensions`, `certificates`, `integrations`, `billing`, `agentAccess` and `actions`. `bonnie.http` is the HTTP layer for routes the client does not wrap. `bonnie.health()` and `bonnie.openapi()` call `/health` and `/v1/openapi.json`.

The clients send the API key in the `bonnie-api-key` header. A key with narrower scopes gets `PermissionDeniedError` on routes outside them; see [api.md](api.md#scopes).

Since 1.0.1, `actions` wraps `/v1/site-actions`: `actions.list({ site })` lists the actions of a host, `actions.retrieve(actionId)` returns one, and `actions.run(actionId, { session_id, params })` runs it in a session that is already on the site of the action. The method signatures of 1.0.0, which took a site and a name, are gone.

### Files with Playwright

A DevTools Protocol client works through the gateway, and the session browser runs on the machine of the platform. Two things follow:

- **Uploads.** Upload the file to the session first with `POST /v1/sessions/{id}/uploads`, and pass the `file_path` of the answer to `setInputFiles`. That path is relative to the session, for example `uploads/report.pdf`. A path on your own disk is refused.
- **Downloads.** `download.path()` and `download.saveAs()` do not apply, because the file is saved in the directory of the session. Fetch the downloads of a session as a ZIP archive with `GET /v1/sessions/{id}/downloads`.

See [agent-platform.md](agent-platform.md#what-the-gateway-restricts).

### Errors

Every failure is a subclass of `BonnieError`:

| Class | When |
|---|---|
| `BadRequestError` | `400` |
| `AuthenticationError` | `401` |
| `PermissionDeniedError` | `403` |
| `NotFoundError` | `404` |
| `ConflictError` | `409` |
| `RateLimitError` | `429` with `Retry-After`; `retryAfter` holds the seconds |
| `ConcurrencyLimitError` | `429` without `Retry-After` |
| `ServerError` | `5xx` |
| `ConnectionError`, `TimeoutError`, `AbortError` | The request did not complete |

```ts
import { ConcurrencyLimitError, RateLimitError } from '@bonnie/sdk';

try {
  await bonnie.sessions.create();
} catch (error) {
  if (error instanceof ConcurrencyLimitError) {
    // Too many sessions are running. End one before trying again.
  } else if (error instanceof RateLimitError) {
    // Too many requests. The client already retried; error.retryAfter says how long to wait.
  } else {
    throw error;
  }
}
```

### Webhook signatures

```ts
import { WEBHOOK_SIGNATURE_HEADER, verifyWebhookSignature } from '@bonnie/sdk';

// `raw` is the request body exactly as received, before JSON parsing.
const header = request.headers[WEBHOOK_SIGNATURE_HEADER];
if (!verifyWebhookSignature(secret, raw, header)) {
  response.writeHead(401).end();
}
```

`verifyWebhookSignatureAsync` does the same in runtimes without `node:crypto`. `signWebhookPayload` builds a header for tests. The default tolerance for the timestamp is 300 seconds.

## Python

### Set-up

The client needs only the standard library. Put it on the path, or install it from the clone:

```sh
export PYTHONPATH=/path/to/bonnie-browser/sdks/python
# or
pip install /path/to/bonnie-browser/sdks/python
```

### A session with Playwright

```python
from playwright.sync_api import sync_playwright
from bonnie import Bonnie

bonnie = Bonnie()  # reads BONNIE_API_KEY and BONNIE_BASE_URL
session = bonnie.sessions.create(browser={"headless": {"active": True}})
print("Watch it at", session["live_view_url"])

try:
    with sync_playwright() as playwright:
        browser = playwright.chromium.connect_over_cdp(session["cdp_url"])
        context = browser.contexts[0] if browser.contexts else browser.new_context()
        page = context.pages[0] if context.pages else context.new_page()
        page.goto("https://example.com")
        print(page.title())
        browser.close()  # disconnects only; the session keeps running
finally:
    bonnie.sessions.delete(session["id"])
```

Playwright is needed only for this example (`pip install playwright`). Answers are plain dictionaries.

### Resources and errors

The resource names follow Python style: `sessions`, `profiles`, `tools`, `tasks`, `applications`, `identities`, `webhooks`, `events`, `batch_sessions`, `volumes`, `extensions`, `certificates`, `integrations`, `billing`, `agent_access` and `actions`. The site actions are `actions.list(site=...)`, `actions.retrieve(action_id)` and `actions.run(action_id, session_id, params=...)`.

The error classes are `BonnieError` and its subclasses `BadRequestError`, `AuthenticationError`, `PermissionDeniedError`, `NotFoundError`, `ConflictError`, `RateLimitError`, `ConcurrencyLimitError`, `ServerError`, `APIConnectionError` and `APITimeoutError`.

`bonnie.with_options(timeout=..., max_retries=...)` returns a copy of the client with other limits.

### Webhook signatures

```python
from bonnie import WEBHOOK_SIGNATURE_HEADER, verify_webhook_signature

# `raw` is the request body as bytes, exactly as received.
if not verify_webhook_signature(secret, raw, headers.get(WEBHOOK_SIGNATURE_HEADER)):
    respond(401)
```

## Examples

`examples/` has runnable programs in both languages: a session driven by Playwright, a stored task run on an interval and a webhook receiver with a self-test. See [../examples/README.md](../examples/README.md).

## Test status

- The TypeScript SDK has unit tests and an end-to-end test against a real platform, which is skipped when no Chromium-family browser is installed. They run in CI with `pnpm -r test`.
- The Python SDK has tests in `sdks/python/tests` that run the client against a local fake server and against a running platform. They run in CI on Linux, with Python 3.12. `tools/sdk/with-platform.mjs` starts a platform for the second kind.
- The Python programs in `examples/` are run by those tests. The TypeScript examples are type-checked and have no automated run.

See [limitations.md](limitations.md).
