# ADR 0003 — API authentication and wire compatibility

- Status: accepted
- Date: 2026-12-07

## Decision

- The REST API listens on `127.0.0.1` only in local mode. Every request needs an API key, sent as `bonnie-api-key: <key>` or `Authorization: Bearer <key>`.
- Requests are rejected unless the `Host` header is a loopback name and, when present, the `Origin` is on the allow list. This blocks DNS rebinding and cross-site requests from pages open in the browser.
- Resource names, routes and payload shapes follow the conventions that are common across browser automation platforms, so existing client code can be pointed at Bonnie by changing the base URL and the key. Extra header names that should be accepted as the API key can be configured with `BONNIE_COMPAT_KEY_HEADERS` (comma separated).
- `429` responses distinguish rate limiting (with `Retry-After`) from concurrency limits (without it).
- One session configuration schema is reused by sessions, batches, tasks and project defaults.