# API

The agent platform has a REST API under `/v1` (a few task routes are under `/v2`), a WebSocket gateway for the DevTools Protocol and a live view. This page covers what every client needs: the address, authentication, errors and limits. The concepts are in [agent-platform.md](agent-platform.md).

## Reference

- [api/openapi.json](api/openapi.json) is the OpenAPI description of every route, with request and response schemas. A running platform serves the same document at `GET /v1/openapi.json`.
- [api/compatibility.md](api/compatibility.md) is the compatibility matrix. It compares the platform with the reference API, route by route.

### The three levels of the matrix

Every route of the reference API is rated on three levels. Each level includes the one before it.

| Level | Meaning | Routes |
|---|---|---:|
| Registered | The platform has a route with the same method and path. | 140 of 140 |
| Implemented | The route does its work. A registered route that is not implemented answers `501`, and the matrix gives the reason. | 137 |
| Validated by schema | A client library of the reference API called the route on a platform running locally, at least one call succeeded, and every request body and every successful response body matched the schemas of the reference description. | 73 |

Read the numbers this way:

- **Registered** says that a client will not get a `404` for the route. It says nothing about fields.
- **Implemented** says that the route works here. Some request fields are accepted and ignored, and some answers have another shape than the reference.
- **Validated by schema** is the only level that says a reference client can use the route unchanged, and only for the calls that were made.

A route that is implemented but not validated is not known to be wrong. No client called it in the validation run, or no call could succeed there (some routes need a language model, a third-party account or a second machine), or a field differed. The matrix ends with the list of differences that the run found. The raw result is in `api/validation.json`.

## Address

| Mode | Address |
|---|---|
| Desktop app | `http://127.0.0.1:4780`. If the port is taken a free one is used; `bonnie://dashboard`, tab Connect, shows the real address. |
| `bonnie serve` | `http://127.0.0.1:4780` unless `--port` or `--host` say otherwise. |
| Server mode | The port published by the container, on the loopback interface of the host. See [../deploy/README.md](../deploy/README.md). |

`GET /health` needs no key and answers with the status and the version.

## Authentication

Every other request needs an API key, in a header:

```text
bonnie-api-key: <key>
Authorization: Bearer <key>
anchor-api-key: <key>
```

`bonnie-api-key` is the primary name. `anchor-api-key` is an alias for existing client code that already sends the key under that name.

The key is read from headers only. A key in a URL (`?apiKey=`) is not a credential, on the REST API and on the WebSocket endpoints alike. The one credential a URL can carry is a [session token](#session-tokens).

Where the key comes from:

- Desktop app: `bonnie://dashboard`, tab Connect.
- `bonnie serve`: the file `api-key` in the data directory; `bonnie serve --show-key` prints it.
- Server mode: `docker compose exec bonnie cat /data/api-key`.

The key is created on first start. The database stores only a SHA-256 hash of it.

Further header names can be added with the environment variable `BONNIE_COMPAT_KEY_HEADERS` (comma separated).

### Scopes

A key carries scopes. The first key has `*`, which grants everything. Keys issued through [agent access pairing](agent-platform.md#agent-access-pairing) carry only the scopes a person approved.

Authorization is deny by default. Every route that takes an API key declares the scope it needs, and the platform refuses to start when a route declares none. A key without the scope gets `403`, and the message names the missing scope. The OpenAPI description lists the scopes of every route. A test in CI (`packages/platform/src/api/authorization-matrix.test.ts`) calls every route with every scope and fails when a route has no scope, or when a public route is not on the short list of public routes.

| Group | Scopes |
|---|---|
| System | `system:read` (the API description at `/v1/openapi.json`) |
| Sessions | `sessions:read`, `sessions:write`, and the three levels of access to a running session: `sessions:view`, `sessions:interact`, `sessions:cdp` |
| Recordings | `recordings:read`, `recordings:write` |
| Profiles | `profiles:read`, `profiles:write` |
| Tools | `tools:use` |
| Identities | `identities:read`, `identities:write` |
| Agent and model providers | `agent:use`, `llm:read`, `llm:write` |
| Tasks | `tasks:read`, `tasks:write`, `tasks:run` |
| Webhooks and events | `webhooks:read`, `webhooks:write`, `events:read` (wait for an event), `events:write` (signal an event) |
| Other resources | `batches:*`, `volumes:*`, `extensions:*`, `certificates:*`, `integrations:*` (each with `read` and `write`), `billing:read`, `agent_access:read`, `agent_access:write` |

`group:*` grants a whole group.

### Access to a running session

`sessions:read` and `sessions:write` cover the session as a record: list, create, configure, end. What a key may do inside a running session is a separate question, with three levels. Each level includes the ones above it in this table.

| Scope | Grants | Examples |
|---|---|---|
| `sessions:view` | Seeing what the session shows. | Screenshot, the list of pages, the downloads of the session. |
| `sessions:interact` | Driving the session through the control routes. | Mouse, keyboard, scroll, clipboard, `goto`, uploads, the `live_view_url`, pointing a tool or a task at the session. |
| `sessions:cdp` | A DevTools Protocol connection through the gateway, and running code in the session. | The `cdp_url`, `/cdp`, `execute-code` with `?sessionId=`, tasks with `code` steps in an existing session. |

**`sessions:cdp` is full control of that session.** A DevTools Protocol connection can read every page, cookie and stored value of the session and can do anything a person could do in it. Grant it only to programs you would hand the session to. The gateway keeps such a connection inside the session; see [what the gateway restricts](agent-platform.md#what-the-gateway-restricts).

Two more rules:

- A key that created a session has all three levels on that session, whatever scopes it carries. The levels decide what a key may do with sessions created by other keys.
- `sessions:control`, the single scope of 1.0.0, is still honoured. A key that carries it holds `sessions:cdp`, `sessions:interact` and `sessions:view`. No route asks for it any more; ask for one of the three levels in new code.

### Session tokens

The `cdp_url` and `live_view_url` returned when a session is created carry session tokens, not the API key. A token is valid for one session and one scope (`cdp`, `live_view` or `live_view_read_only`). A token cannot be used for another session, on any route or endpoint. Hand tokens, not the key, to anything that only needs to connect to or watch one session.

A session answer contains `cdp_url` only for a key that may hold `sessions:cdp` access to that session, and `live_view_url` only for a key that may hold `sessions:interact` access.

### Host and Origin checks

Before authentication, the platform checks two headers:

- `Host` must be a loopback name (`127.0.0.1`, `localhost`, `[::1]`) or a name on the allow list. Requests addressed to any other name get `403`.
- `Origin`, when present, must be the platform's own origin or one on the allow list. Otherwise the request gets `403`.

The allow lists are empty in the desktop app. `bonnie serve` and server mode read them from `BONNIE_ALLOWED_HOSTS` and `BONNIE_ALLOWED_ORIGINS` (comma separated).

The WebSocket endpoints apply the same rules before the upgrade. In practice: command line tools and server-side programs work without any setup, and a web page cannot call the API unless you allow its origin. The full description is in [security.md](security.md#the-local-api).

## Requests and responses

Request bodies are JSON. An empty body is accepted where every field is optional. A path with a trailing slash is the same route: `/v1/sessions/` is `/v1/sessions`. Most successful answers wrap the result in `data`:

```json
{ "data": { "id": "…", "cdp_url": "ws://127.0.0.1:4780/cdp?…", "live_view_url": "http://127.0.0.1:4780/live/…" } }
```

A first request:

```sh
curl -X POST http://127.0.0.1:4780/v1/sessions \
  -H "bonnie-api-key: $BONNIE_API_KEY" \
  -H "content-type: application/json" \
  -d '{"session": {"initial_url": "https://example.com"}}'
```

## Errors

Errors have one shape:

```json
{ "error": { "code": 404, "message": "Not found." } }
```

`code` repeats the HTTP status. `message` says what to change.

| Status | Meaning |
|---|---|
| `400` | The body or the query is invalid. The message names the fields. |
| `401` | The API key or the session token is missing or invalid. |
| `403` | The key lacks the scope, or the `Host` or `Origin` header is not allowed. |
| `404` | The resource or the route does not exist. |
| `409` | Conflict, for example a name that is already taken. |
| `412` | A precondition is missing, for example no model provider is configured for the agent. |
| `429` | Rate limit or concurrency limit. See below. |
| `500` | The platform or a browser command failed. |
| `501` | The route exists for compatibility but has no implementation here. |

### `429`: two meanings

| | Rate limit | Concurrency limit |
|---|---|---|
| Cause | Too many requests, or too many session creations, in the current minute. | Too many sessions are running at once. |
| `Retry-After` header | Present, in seconds. | Absent. |
| Other headers | `RateLimit`, `RateLimit-Policy` | none |
| What to do | Wait and retry. | End a session, then retry. |

Default limits for one API key: 1200 requests a minute, 60 session creations a minute and 10 concurrent sessions for the whole platform.

Routes that take no credential at all, such as `/health` and the agent access pairing routes, are limited by remote address instead: 600 requests a minute, and 10 new agent access requests a minute. Every program on the same computer reaches the platform from the loopback address, so local callers share these two limits.

### Routes that answer `501`

| Method | Path | Reason |
|---|---|---|
| `GET` | `/v1/agent-access/appendix/{appendixRef}` | The reference service publishes documents of its own here. A local platform has none. |
| `POST` | `/v2/tasks/generate` | Generating a task from a description needs a language model, and none is included. |
| `GET` | `/v2/tasks/{taskId}/generation-status` | Status of the generation above. |

## Files of a session

- `POST /v1/sessions/{id}/uploads` takes a file as `multipart/form-data` and stores it in the upload directory of the session. One file may be up to 100 MiB. The answer holds `file_path`, which is relative to the session, for example `uploads/report.pdf`. Pass that value to `DOM.setFileInputFiles` or to Playwright `setInputFiles` through the gateway.
- `POST /v1/sessions/{id}/agent/files` hands files to the browsing agent of a session, as `multipart/form-data` with up to 50 files, or as one file sent as `application/octet-stream`. The same limit of 100 MiB applies to each file.
- `GET /v1/sessions/{id}/downloads` returns every file the session downloaded, as a ZIP archive. This is the way to fetch downloads: the session browser saves them in the directory of the session on the machine that runs the platform, whatever path a DevTools Protocol client asked for.

## WebSocket endpoints

| Endpoint | Purpose | Credential |
|---|---|---|
| `/cdp`, `/cdp/<session id>` | DevTools Protocol gateway | A `cdp` session token in the URL, or an API key with `sessions:cdp` in a header |
| `/live/<session id>/ws` | Live view stream and input | A `live_view` or `live_view_read_only` session token |

The accepted URL forms and the method policy of the gateway are in [agent-platform.md](agent-platform.md#cdp-gateway).

## Versioning

The public surface is the REST API, the gateway endpoints, the session configuration schema and the command line flags. From 1.0.0 on, a breaking change to it needs a major release. See [../CONTRIBUTING.md](../CONTRIBUTING.md).

Version 1.0.1 is an exception made for security: the API key is no longer accepted in a URL, the `file_path` of an upload is relative to the session, and downloads of a session are fetched through the API. The [changelog](../CHANGELOG.md) lists these under "Changed".

## Rules that cross scopes

- A session configuration needs the scope of every stored resource it uses: `identities:read` for `identities`, `profiles:read` for `browser.profile` (and `profiles:write` with `persist`), `extensions:read` for `browser.extensions`, `volumes:read` or `volumes:write` for `browser.volume`, and `integrations:read` for `integrations`. The same holds for batches and tasks that carry a session configuration.
- Passing `?sessionId=` to a tool route (`fetch/webpage`, `screenshot`, `page-pdf`, `perform-web-task`) also needs `sessions:interact`. `execute-code` with `?sessionId=` needs `sessions:cdp`.
- Running a task or a site action in an existing session needs `sessions:interact`, and `sessions:cdp` when it has `code` steps.
- Event names are one namespace shared by every key. A key with `events:read` that waits for a name receives the data of whoever signals that name, so put nothing in a signal that not every holder of `events:read` may see.
- A model provider whose `base_url` points to this computer or a private network needs `allow_private_network: true`. Changing `base_url` without sending a new `api_key` removes the stored key.
- The login and verification addresses of an auth flow must be on the host of its application.
- The code an agent shows when it asks for access is returned only to that agent; listings never include it.
