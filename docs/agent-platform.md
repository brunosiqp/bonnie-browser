# Agent platform

The agent platform lets programs create browser sessions and drive them. It runs inside the Bonnie desktop app, and the same code runs without the app in [server mode](../deploy/README.md). This page explains the concepts. Route details are in [api.md](api.md) and in the [OpenAPI description](api/openapi.json).

## Where it runs

In the desktop app the platform starts with the browser and listens on `http://127.0.0.1:4780`. If the port is taken, a free port is used. The dashboard at `bonnie://dashboard` shows the address, the API key and the running sessions. The platform keeps its data in its own `platform` directory, apart from your personal profile.

The dashboard has these tabs:

| Tab | Purpose |
|---|---|
| Sessions | Start a session, watch it, end it. |
| Connect | The address, the API key, a first request and an MCP client configuration. |
| Agent | Hand a task to the browsing agent and manage model providers. |
| Access | Approve or deny agents that ask for a key of their own. |
| Tasks, Identities, Webhooks, Profiles | Read-only lists. Create these through the API, the SDKs or the command line. |

## Sessions

A session is one isolated browsing environment with its own cookies and storage. You create it with `POST /v1/sessions` and end it with `DELETE /v1/sessions/{id}`. The answer to the creation request holds:

- `id`: the session identifier;
- `cdp_url`: a WebSocket URL for DevTools Protocol clients;
- `live_view_url`: a page that shows the session.

Both URLs carry session tokens, so the API key does not have to leave the program that created the session.

The request body is the session configuration. It has a `session` section (initial URL, tags, recording, proxy, timeouts, live view options) and a `browser` section (driver, profile, headless, viewport and other switches). Unknown keys are dropped, not rejected. The schema accepts some switches that this platform does not act on; the OpenAPI description lists every field.

Defaults:

| Setting | Default |
|---|---|
| Idle timeout | 5 minutes without any connection |
| Maximum duration | 20 minutes |
| Viewport | 1440 x 900 |
| Recording | on |
| Concurrent sessions | 10 |

Timeouts are given in minutes in `session.timeout.idle_timeout` and `session.timeout.max_duration`; `-1` disables a limit.

### The two drivers

A driver is the part that starts the browser for a session. Choose one with `browser.driver`.

| Driver | Where the session runs | Notes |
|---|---|---|
| `chromium-proc` (default) | A separate Chromium-family process with its own user data directory. The platform drives it over a pipe, so the browser opens no debugging port. | Supports headless sessions, new pages and new browser contexts. Needs Google Chrome, Microsoft Edge or Chromium on the machine, or a path in `BONNIE_CHROMIUM`. |
| `electron-tab` | A visible tab in a Bonnie window, in a storage partition created for that session. | Desktop app only. No headless mode and no extra browser contexts. Agent tabs cannot open `bonnie://` pages or local files. |

The dashboard calls the first one "Isolated browser" and the second one "Visible window".

## CDP gateway

Clients never connect to a browser directly, and there is nothing to connect to: no session browser listens on a debugging port. The gateway is the only way in. It checks the credential, routes the connection to one session, applies a method policy to what the client sends and counts connections for the idle timeout.

The simplest path is to pass the `cdp_url` of the session to `connectOverCDP` in Playwright or to `connect` in Puppeteer. See [sdk.md](sdk.md).

```ts
const browser = await chromium.connectOverCDP(session.cdp_url);
```

The gateway accepts:

| Form | Credential |
|---|---|
| `ws://127.0.0.1:4780/cdp?token=<session token>` | The session token in the URL. This is what `cdp_url` holds. |
| `ws://127.0.0.1:4780/cdp?sessionId=<id>` | An API key with `sessions:cdp`, in a header. |
| `ws://127.0.0.1:4780/cdp/<id>`, with an optional `/devtools/browser/...` or `/devtools/page/...` suffix | Either of the two. |
| `http://127.0.0.1:4780/cdp/<id>/json/version` and `/json/list` | Either of the two. |

An API key is read from a header only (`bonnie-api-key`, `Authorization: Bearer` or `anchor-api-key`). A key in the URL is not accepted. With a client that takes headers:

```ts
const browser = await chromium.connectOverCDP(`ws://127.0.0.1:4780/cdp?sessionId=${session.id}`, {
  headers: { 'bonnie-api-key': process.env.BONNIE_API_KEY },
});
```

The discovery documents (`/json/version`, `/json/list`) answer with WebSocket URLs that point back at the gateway and carry a session token, never the API key. A caller that presented a session token gets that token back. A caller that presented an API key gets a `cdp` token of that one session that lives for 5 minutes and works from the caller's address only. Open the connection soon after reading the document.

A DevTools Protocol connection is full control of the session it belongs to. It needs a `cdp` session token or the scope `sessions:cdp`; see [api.md](api.md#access-to-a-running-session).

### What the gateway restricts

A session belongs to its client, so almost every protocol method is forwarded unchanged. The session browser, however, runs on the computer of the person who started the platform, with that person's rights. The gateway therefore keeps a connection inside the session: a message may not name a place on that computer outside the directories of the session, and may not load a local file or a page of the browser itself.

| Area | Behaviour | What a client sees |
|---|---|---|
| Downloads | `Browser.setDownloadBehavior` and `Page.setDownloadBehavior` always save into the download directory of the session, whatever path the client named. | The download succeeds, but the file is on the machine that runs the platform. Playwright `download.path()` and `download.saveAs()` do not apply. Fetch the files with `GET /v1/sessions/{id}/downloads`. |
| File inputs | `DOM.setFileInputFiles`, `Page.handleFileChooser` and the files of `Input.dispatchDragEvent` take files from the session directories only. | Upload the file first with `POST /v1/sessions/{id}/uploads` and use the `file_path` of the answer, which is relative to the session (`uploads/report.pdf`). Any other path is answered with a protocol error. |
| Navigation | `Page.navigate`, `Target.createTarget` and the methods that load or redirect a request accept `http:`, `https:`, `about:blank`, `about:srcdoc`, `data:`, `blob:`, `javascript:` and the pages of extensions installed in the session. | Other addresses, such as local files and the pages of the browser itself, are answered with a protocol error. |
| Host-reaching methods | The domains `PWA`, `Tethering`, `Cast` and `SystemInfo`, and the methods `Target.exposeDevToolsProtocol`, `Target.setRemoteLocations`, `Extensions.loadUnpacked` and `Browser.getBrowserCommandLine`, are refused. They act on the computer or on other devices, not on the session. | A protocol error. Install extensions through the extensions API. |
| Size | One message may be up to 256 MiB. A client that stops reading is disconnected once 64 MiB wait for it. | The WebSocket closes; the session and its other clients go on. |

A refused command gets an ordinary protocol error answer with the code `-32000` and a message that says what to do instead. The connection stays open.

The `electron-tab` driver is stricter. An agent tab lives in the same process as the Bonnie window, so its clients get a fixed list of the protocol domains that page automation needs (`Page`, `DOM`, `Runtime`, `Input`, `Network`, `Emulation` and similar). A command outside the list is refused, including commands that a later browser version adds. Playwright and Puppeteer work within that list; a client that needs the whole protocol should use `chromium-proc`.

The REST routes, tasks, the agent and the initial URL of a session accept `http:`, `https:`, `about:blank` and `data:` addresses.

## Session tokens and the live view

A session token is a credential for one session. It has one scope, an expiry (24 hours by default), and it can be single-use or limited to a list of IP addresses. Only a hash of the token is stored.

| Scope | Grants |
|---|---|
| `cdp` | A DevTools Protocol connection through the gateway. |
| `live_view` | The live view, with mouse and keyboard input. |
| `live_view_read_only` | The live view, watching only. |

Create more tokens with `POST /v1/sessions/{id}/tokens` and revoke them with `DELETE /v1/sessions/{id}/tokens/{token_id}`.

A token belongs to its session. It is refused for any other session, on the REST routes, the gateway and the live view.

The live view is a page at `/live/<session_id>?token=<token>`. It shows a screencast of the active page of the session. It can be embedded in a frame by the platform's own origin and by the origins on the allow list (`BONNIE_ALLOWED_ORIGINS`); other pages cannot frame it. It works the same way for both drivers. Set `session.live_view.read_only` to make every live view of a session watch-only.

## Recordings

A session is recorded unless `session.recording.active` is `false`. A recording has three parts: screencast frames, the console log and a basic HAR built from network events.

When the recording stops, the frames are encoded to MP4 if an `ffmpeg` binary is found through `BONNIE_FFMPEG` or `PATH`. Without `ffmpeg` they are delivered as a Motion JPEG file with a JSON timing file.

Routes under `/v1/sessions/{id}/recordings` pause, resume, list, fetch and delete recordings.

Recordings and live views show whatever the session shows. Text typed through a secret placeholder is concealed on screen while it is typed, but other content of a page is not masked by default.

## Profiles

A platform profile is the saved browser state of a session: cookies and storage that a later session can start from. This is not the same thing as a personal browser profile.

- Save one from a running session with `POST /v1/profiles`.
- Start a session from it with `browser.profile.name`. Add `browser.profile.persist: true` to write the state back when the session ends.

## Identities and secrets

Identities let an automation be logged in to a site without holding the password.

- An **application** is a site, identified by its host.
- An **auth flow** describes how to log in to that application.
- An **identity** is one account of an application, with its credentials. The supported credential types are user name and password, an authenticator secret (one-time codes are computed locally) and custom fields.

Credentials and the captured browser state are stored in an encrypted vault. The database holds metadata only. Every use of an identity is written to an audit table.

To use one, list it in the session configuration: `"identities": [{ "id": "<identity id>" }]`. The platform restores the stored state, checks that the account is still logged in and logs in again if it is not. When a login needs a person, for example for a code sent by e-mail, the platform publishes `identity.needs_attention` and waits.

### Secret placeholders

Agents and tasks never see secret values. They get the names of the secrets available in the session and type one by writing its placeholder:

```text
<secret>NAME</secret>
```

The platform replaces the placeholder with the value at the moment of typing, conceals the field on screen while it does so, and masks the value with the placeholder in everything the agent or the task reports. A secret can be limited to a list of domains; typing it on any other host fails.

## Tasks and scheduling

A task is a stored, versioned automation. Its definition is a list of steps:

| Step | What it does |
|---|---|
| `navigate`, `click`, `fill`, `select`, `press`, `wait` | Page actions. Targets are CSS selectors or role and name pairs. |
| `extract` | Reads text, attributes or structured fields from the page. |
| `assert`, `set`, `if`, `for_each` | Checks, variables and control flow. |
| `code` | Runs a snippet in a sandbox with a time limit. |
| `site_action` | Calls a stored, named action. |
| `agent` | Hands a prompt to the browsing agent for the part that cannot be scripted. |

Tasks have a draft and deployed versions. Runs are kept as executions with their result. The routes are under `/v1/task`, and `POST /v2/tasks/{taskId}/run` with `GET /v2/tasks/runs/{runId}/status` starts a run and polls it.

A task can carry a schedule:

```json
{ "schedule": { "cron": "0 7 * * 1-5", "enabled": true, "input": { "name": "value" } } }
```

`cron` is a five-field expression (minute, hour, day of month, month, day of week) evaluated in UTC. The scheduler looks for due tasks every 20 seconds while the platform is running. A scheduled run is skipped when the previous run of the same task is still going. If the platform was stopped when runs were due, the task runs once after the next start, not once for every missed time.

## The browsing agent and model providers

`POST /v1/tools/perform-web-task` gives the AI agent a prompt and, optionally, a starting URL. The agent works in a session of its own, reads a snapshot of the page, decides on the next action and repeats until the task is done or it needs a person. Poll `GET /v1/tools/perform-web-task/{workflowId}/status` for the result.

The agent needs a language model, and Bonnie does not ship one. You bring your own key:

```sh
curl -X POST http://127.0.0.1:4780/v1/llm-providers \
  -H "bonnie-api-key: $BONNIE_API_KEY" -H "content-type: application/json" \
  -d '{"name":"main","kind":"chat-completions","base_url":"https://host/v1","model":"<model>","api_key":"<provider key>"}'
```

- `kind` is the wire format of the provider: `chat-completions` or `messages`.
- The key is stored in the encrypted vault and is never returned by the API.
- The first provider becomes the default. A request can name another one with `provider`.
- Without any provider, agent requests answer `412`.

The platform library also exports a `MockProvider` that replays scripted replies. It is registered in code through the `llmProviders` option of `createPlatform` and exists for tests; it cannot be selected through the API.

Pages visited by the agent are untrusted content, and what a page shows can steer the agent. Give a session only the identities and secrets it needs.

### When the agent needs a person

The agent stops and asks instead of guessing. Pending requests are listed at `GET /v1/sessions/pending-interventions`, and a person answers with `POST /v1/sessions/{id}/agent/respond-to-human-intervention`.

Human verification challenges (CAPTCHAs) follow the same rule. The platform notices the challenge frame, flags the session, publishes `intervention.requested` and waits for a person to complete the challenge in the live view. It never solves a challenge automatically.

## Webhooks

A webhook is a URL that receives platform events as HTTP `POST` requests. Register one with `POST /v1/webhooks`. The signing secret is shown once, in the answer to that request.

Events include `session.created`, `session.ready`, `session.failed`, `session.terminated`, `session.download.ready`, `identity.authenticated`, `identity.needs_attention`, `intervention.requested`, `intervention.resolved`, `agent.intervention.requested`, `agent_access.requested`, `agent_access.approved` and `agent_access.denied`.

### Signature

Every delivery carries the header `Bonnie-Signature`:

```text
Bonnie-Signature: t=<unix seconds>,v1=<hex digest>
```

The digest is HMAC-SHA256 with the signing secret over the string `<t>.<raw body>`. A receiver must:

1. compute the digest over the bytes exactly as received, before any JSON parsing;
2. compare it in constant time with `v1`;
3. reject a timestamp that is more than 300 seconds away from its own clock.

During a secret rotation (`POST /v1/webhooks/{id}/rotate-secret`) the header carries one signature for each active secret. Both SDKs ship a verification function; see [sdk.md](sdk.md).

### Delivery

A delivery that fails is retried up to five more times, with waits of 2.5, 5, 10, 20 and 40 seconds. The header `Bonnie-Delivery-Attempt` carries the attempt number. Each attempt times out after 10 seconds. Answer quickly with a `2xx` status and do slow work afterwards. `POST /v1/webhooks/{id}/test` sends a test event.

## Agent access pairing

An agent that has no API key can ask for one. A person stays in control of the decision.

1. The agent calls `POST /v1/agent-access` without a key, with its name and the scopes it wants. It receives a request id, a short user code such as `BCDF-2345` and a secret poll token.
2. The agent shows the user code to its user.
3. The user opens the **Access** tab of the dashboard, finds the request, types the same code and presses Approve, or presses Deny. Typing the code proves that the request on screen is the one the user's own agent made.
4. The agent polls `GET /v1/agent-access/challenge?request_id=<id>` with the poll token as a bearer token. Once approved, the answer holds an API key limited to the approved scopes. The key is handed out exactly once.

A request expires after 10 minutes. When a request names no scopes, the key gets `sessions:read`, `sessions:write`, `sessions:cdp` and `tools:use`. `sessions:cdp` is full control of a session, so an agent that needs less should ask for `sessions:interact` or `sessions:view`. An approval can grant only scopes that the approver holds. A grant can be revoked from the same tab.

Filing requests is limited to 10 a minute for one remote address.

## Rate limits and `429`

The platform answers `429` in two different situations, and a client must tell them apart:

| Situation | `Retry-After` header | What to do |
|---|---|---|
| Rate limit: too many requests in the current minute | present, in seconds | Wait that long and retry. |
| Concurrency limit: too many sessions running at once | absent | Retrying does not help. End a session first. |

Default limits for one API key: 1200 requests a minute and 60 session creations a minute, counted in fixed one-minute windows. Rate-limited answers also carry `RateLimit` and `RateLimit-Policy` headers. The SDKs raise `RateLimitError` in the first case and `ConcurrencyLimitError` in the second.

## Other resources

The API also has routes for session batches, volumes (shared file storage for sessions), session uploads and downloads, session extensions, certificates, integrations and one-shot tools (fetch a page, screenshot, PDF). They are described in the [OpenAPI description](api/openapi.json) and listed in the [compatibility matrix](api/compatibility.md).

## Security boundaries

- The API listens on the loopback interface and every request needs an API key, sent in a header.
- The `Host` header must be a loopback name or a name on the allow list, and an `Origin` header must be the platform's own or on the allow list. A web page open in a browser on the same machine cannot call the API.
- Every route declares its scopes, and a route without a declaration is refused.
- The `sessions:cdp` scope, and a `cdp` session token, give full control of the browser of one session. The gateway keeps that control inside the session.
- Session browsers open no debugging port. Personal browsing and agent sessions do not share storage or a debugging endpoint.

The protections are described in [security.md](security.md) and the threat model is in [SECURITY.md](../SECURITY.md). Known gaps are in [limitations.md](limitations.md).
