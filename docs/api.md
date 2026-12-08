# API

The agent platform has a REST API under `/v1` (a few task routes are under `/v2`), a WebSocket gateway for the DevTools Protocol and a live view. This page covers what every client needs: the address, authentication, errors and limits. The concepts are in [agent-platform.md](agent-platform.md).

## Reference

- [api/openapi.json](api/openapi.json) is the OpenAPI description of every route, with request and response schemas. A running platform serves the same document at `GET /v1/openapi.json`.
- [api/compatibility.md](api/compatibility.md) is the route coverage matrix. 140 of 140 reference routes are registered: 137 are implemented and 3 answer `501`. A matching route means the endpoint exists, not that every request and response field is equivalent.

## Address

| Mode | Address |
|---|---|
| Desktop app | `http://127.0.0.1:4780`. If the port is taken a free one is used; `bonnie://dashboard`, tab Connect, shows the real address. |
| `bonnie serve` | `http://127.0.0.1:4780` unless `--port` or `--host` say otherwise. |
| Server mode | The port published by the container, on the loopback interface of the host. See [../deploy/README.md](../deploy/README.md). |

`GET /health` needs no key and answers with the status and the version.

## Authentication

Every other request needs an API key, in one of two headers:

```text
bonnie-api-key: <key>
Authorization: Bearer <key>
```

Where the key comes from:

- Desktop app: `bonnie://dashboard`, tab Connect.
- `bonnie serve`: the file `api-key` in the data directory; `bonnie serve --show-key` prints it.
- Server mode: `docker compose exec bonnie cat /data/api-key`.

The key is created on first start. The database stores only a SHA-256 hash of it.

Extra header names that should be accepted as the API key can be set with the environment variable `BONNIE_COMPAT_KEY_HEADERS` (comma separated). This helps when existing client code sends the key under another header name.

### Scopes

A key carries scopes. The first key has `*`, which grants everything. Keys issued through [agent access pairing](agent-platform.md#agent-access-pairing) carry only the scopes a person approved.

| Group | Scopes |
|---|---|
| Sessions | `sessions:read`, `sessions:write`, `sessions:control` |
| Recordings | `recordings:read`, `recordings:write` |
| Profiles | `profiles:read`, `profiles:write` |
| Tools | `tools:use` |
| Identities | `identities:read`, `identities:write` |
| Agent and model providers | `agent:use`, `llm:read`, `llm:write` |
| Tasks | `tasks:read`, `tasks:write`, `tasks:run` |
| Webhooks and events | `webhooks:read`, `webhooks:write`, `events:write` |
| Other resources | `batches:*`, `volumes:*`, `extensions:*`, `certificates:*`, `integrations:*` (each with `read` and `write`), `billing:read`, `agent_access:read`, `agent_access:write` |

`group:*` grants a whole group. `sessions:control` gives full control of the browser of a session. A key with this scope can open a DevTools Protocol connection through the gateway, and that connection can do anything the browser can do in that session.

### Session tokens

The `cdp_url` and `live_view_url` returned when a session is created carry session tokens, not the API key. A token is valid for one session and one scope (`cdp`, `live_view` or `live_view_read_only`). Hand tokens, not the key, to anything that only needs to connect to or watch one session.

### Host and Origin checks

Before authentication, the platform checks two headers:

- `Host` must be a loopback name (`127.0.0.1`, `localhost`, `[::1]`) or a name on the allow list. Requests addressed to any other name get `403`.
- `Origin`, when present, must be the platform's own origin or one on the allow list. Otherwise the request gets `403`.

The allow lists are empty in the desktop app. `bonnie serve` and server mode read them from `BONNIE_ALLOWED_HOSTS` and `BONNIE_ALLOWED_ORIGINS` (comma separated).

The WebSocket endpoints apply the same rules before the upgrade. In practice: command line tools and server-side programs work without any setup, and a web page cannot call the API unless you allow its origin.

## Requests and responses

Request bodies are JSON. An empty body is accepted where every field is optional. Most successful answers wrap the result in `data`:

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

### Routes that answer `501`

| Method | Path |
|---|---|
| `GET` | `/v1/agent-access/appendix/{appendixRef}` |
| `POST` | `/v2/tasks/generate` |
| `GET` | `/v2/tasks/{taskId}/generation-status` |

## WebSocket endpoints

| Endpoint | Purpose | Credential |
|---|---|---|
| `/cdp`, `/cdp/<session id>` | DevTools Protocol gateway | A `cdp` session token, or the API key |
| `/live/<session id>/ws` | Live view stream and input | A `live_view` or `live_view_read_only` session token |

The accepted URL forms are listed in [agent-platform.md](agent-platform.md#cdp-gateway).

## Versioning

The public surface is the REST API, the gateway endpoints, the session configuration schema and the command line flags. From 1.0.0 on, a breaking change to it needs a major release. See [../CONTRIBUTING.md](../CONTRIBUTING.md).

## Rules that cross scopes

- Creating a session with `identities` also needs `identities:read`.
- Passing `?sessionId=` to a tool route (`fetch/webpage`, `screenshot`, `page-pdf`, `execute-code`, `perform-web-task`) also needs `sessions:control`.
- A model provider whose `base_url` points to this computer or a private network needs `allow_private_network: true`. Changing `base_url` without sending a new `api_key` removes the stored key.
- The login and verification addresses of an auth flow must be on the host of its application.
- The code an agent shows when it asks for access is returned only to that agent; listings never include it.
