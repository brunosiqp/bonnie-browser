# ADR 0002 — Two session drivers: isolated Chromium process and visible tab

- Status: accepted
- Date: 2026-12-07

## Context

Automation clients (Playwright, Puppeteer) connect to a session through the DevTools Protocol. The spike in `spikes/cdp` measured what Electron exposes:

| Check | Electron host | Isolated Chrome / Edge process |
|---|---|---|
| connect, read existing page, fill, screenshot, navigate | works | works |
| `newPage` (`Target.createTarget`) | not supported | works |
| `newContext` (`Target.createBrowserContext`) | not supported | works |
| start-up time | n/a | about 0.5 s |

A single debugging port on the main app would also expose the owner's personal tabs to every client.

## Decision

- **`chromium-proc` (default for agent sessions):** every session is its own Chromium-family process with a dedicated user data directory. The platform talks to it over a debugging pipe (`--remote-debugging-pipe`), so the browser opens no debugging port; external access is only through the gateway, which shares the one pipe between clients. The engine is resolved in this order: explicit path from settings, a Chromium build managed by Bonnie, Google Chrome, Microsoft Edge. The same driver runs inside the container image in server mode.
- **`electron-tab` (visible sessions inside the Bonnie window):** the session is a tab in a dedicated partition. Clients reach it only through the gateway, which attaches with the per-tab debugger API and exposes that single target.
- Clients never talk to a browser directly. The gateway authenticates the token, routes to the right session, counts connections for the idle timeout and injects Bonnie events.

## Consequences

- Personal browsing and agent sessions never share a process, a profile or a debugging endpoint.
- The live view is a screencast of the session rendered in a Bonnie tab or an embeddable page, so it works the same for both drivers.
- `electron-tab` sessions do not support creating extra contexts; this is listed in the compatibility matrix.