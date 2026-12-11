# Architecture

Bonnie Browser is one Electron application with two jobs: a desktop browser for its owner, and a local platform that lets automation clients create and drive browser sessions. The two share a process but not their data, their storage partitions or their debugging endpoints.

The names in this document are the ones used in the source. The decisions behind the structure are in [`docs/adr/`](adr/).

## Overview

```mermaid
flowchart TB
  clients["Automation clients<br/>REST, Playwright, Puppeteer"]

  subgraph app["Bonnie desktop app: Electron main process (apps/desktop)"]
    direction TB
    entry["index.ts<br/>single instance, registers the bonnie:// scheme"]
    ctx["AppContext<br/>settings, log, sessions, services"]
    win["BrowserWindowController<br/>one per window (BaseWindow)"]
    internal["registerInternalProtocol<br/>serves bonnie:// pages"]
    bridge["IPC: bonnie:cmd, bonnie:page, autofill"]
    services["Services<br/>NetworkGuard, DownloadManager, ExtensionManager,<br/>Updater, permissions, autofill"]
    start["startAgentPlatform<br/>services/agent-platform.ts"]

    subgraph profile["Profile and vault: ProfileData"]
      direction TB
      bstore[("BrowserStore<br/>browser.db")]
      vault[("Vault<br/>vault.json, AES-256-GCM")]
      keys["OsKeyProvider<br/>vault.key wrapped by safeStorage / DPAPI"]
    end

    subgraph platform["Agent platform: createPlatform (packages/platform)"]
      direction TB
      api["REST API<br/>buildApiServer, /v1 routes"]
      guards["Request guards<br/>ApiKeyService, Host / Origin check, RateLimiter"]
      engine["SessionEngine"]
      tokens["SessionTokenService"]
      gateway["CdpGateway<br/>/cdp"]
      live["LiveView<br/>/live/:session_id"]
      rec["RecordingService<br/>frames, console log, HAR"]
      pstore[("Store<br/>platform database")]
      dproc["ChromiumProcDriver<br/>driver: chromium-proc"]
      dtab["ElectronTabDriver<br/>driver: electron-tab<br/>(registered by the desktop app)"]
    end
  end

  subgraph renderers["Sandboxed renderer processes"]
    direction TB
    ui["UI view<br/>WebContentsView, preload/ui.js, React chrome"]
    tabs["Tab views<br/>one WebContentsView per tab, preload/page.js"]
    pages["Internal pages<br/>bonnie://newtab, settings, history, dashboard, ..."]
    agenttab["Agent tab<br/>partition agent-&lt;sessionId&gt;"]
  end

  chromium["Chromium-family process per session<br/>own user data directory,<br/>driven over a pipe, no debugging port"]

  entry --> ctx
  entry --> start
  ctx --> win
  ctx --> internal
  ctx --> bridge
  ctx --> services
  ctx --> profile
  keys --> vault
  vault --> bstore
  win --> ui
  win --> tabs
  internal --> pages
  ui <--> bridge
  pages <--> bridge
  start --> platform

  clients -- "HTTP 127.0.0.1:4780 + API key" --> guards
  guards --> api
  api --> engine
  api --> tokens
  api --> rec
  engine --> pstore
  engine --> dproc
  engine --> dtab
  clients -- "WebSocket /cdp" --> gateway
  clients -- "/live page and WebSocket" --> live
  gateway --> engine
  live --> engine
  rec --> engine
  dproc -- "CDP over a pipe" --> chromium
  dtab -- "per-tab debugger API" --> agenttab
  win --> agenttab
  pages -- "dashboard: platform.request" --> api
```

## Desktop application

### Main process

`apps/desktop/src/main/index.ts` is the entry point. It sets the user data directory, registers `bonnie` as a privileged scheme, takes the single-instance lock, creates the `AppContext` and then starts the agent platform. URLs passed on the command line (default-browser launches) are opened in the running instance.

`AppContext` (`context.ts`) is the application-wide state: user interface settings, preferences, the log, the open windows, the Electron sessions and the services. It prepares each Electron session once: internal protocol, permission handling and the other per-session hooks.

| Service | File | Role |
|---|---|---|
| `NetworkGuard` | `services/network.ts` | Tracker blocking and HTTPS-first navigation. |
| `DownloadManager` | `services/downloads.ts` | Download tracking, file naming and the internet origin mark on Windows. |
| `ExtensionManager` | `services/extensions.ts` | Verifies the signature of extension packages (`services/crx3.ts`), unpacks and loads them. |
| `Updater` | `services/updater.ts` | Update checks. |
| `attachPermissions` | `services/permissions.ts` | Site permission prompts and stored decisions. |
| `registerAutofill` | `services/autofill.ts` | Password fill and capture for the page preload. |
| `OsKeyProvider` | `services/key-store.ts` | Wraps the vault key with the operating system. |
| default browser | `services/default-browser.ts` | Windows registration as a browser. |
| `ElectronTabDriver` | `services/agent-driver.ts` | The `electron-tab` session driver. |
| `startAgentPlatform` | `services/agent-platform.ts` | Creates and starts the platform inside the app. |

### Windows, UI and tabs

`BrowserWindowController` (`window.ts`) owns one `BaseWindow`. Inside it:

- one **UI view**, a `WebContentsView` that loads the React interface (`renderer/index.html`) with `preload/ui.js`. It draws the toolbar, tab strip and menus and cannot navigate anywhere else;
- one **tab view** per tab, a `WebContentsView` with `preload/page.js`, bound to the window's Electron session.

Both kinds run sandboxed, with context isolation and without Node.js integration. The UI sends commands over the `bonnie:cmd` IPC channel; the main process accepts them only from the UI view of a known window.

A page that opens a real popup gets a `PopupWindow` (`popup-window.ts`): a window of its own with the page below a read-only address strip. The strip is a separate view with its own preload (`preload/popup-bar.js`), and its content (origin and security indicator) is built in the main process. The page decides only the size and the position of its popup. `OpenLimiter` (`shared/open-limiter.ts`) caps how many windows and tabs one page may open. This is the same for personal windows and for agent tabs.

A window uses one of three kinds of session:

| Window | Electron session |
|---|---|
| normal | `persist:profile-<id>`, the profile's persistent partition |
| private | `private-<uuid>`, in memory, discarded with the window |
| agent | `agent-<sessionId>`, created by `ElectronTabDriver` for one platform session |

### The `bonnie://` protocol

`registerInternalProtocol` (`internal.ts`) serves the internal pages: `newtab`, `settings`, `history`, `bookmarks`, `downloads`, `passwords`, `extensions`, `dashboard`, `diagnostics` and `about`. Each is a host under the scheme, for example `bonnie://settings/`. Unknown hosts get a 404.

All of them load the same React bundle (`renderer/pages.html`), served from the renderer output directory in a packaged build and from the dev server in development. HTML responses carry a Content Security Policy that allows scripts only from the application itself.

Internal pages are reached from the address field, the menus and other internal pages. A navigation that web content starts towards a `bonnie://` address is refused (`page-guards.ts`), in tabs and in popups.

Internal pages talk to the main process through the page bridge (`pages.ts`, IPC channel `bonnie:page`). The `dashboard` page uses it to call the platform's REST API in-process: the main process injects the request into the API server with the key attached. The dashboard also displays the API key so the owner can copy it.

### Profile and vault

`ProfileData` (`data.ts`) opens the data of one profile, under `<userData>/profiles/default`:

| File | Component | Content |
|---|---|---|
| `browser.db` | `BrowserStore` (`@bonnie/browser-core`) | History, bookmarks, downloads, passwords, site settings, session state. SQLite through `node:sqlite`. |
| `vault.json` | `Vault` (`@bonnie/vault`) | Secrets sealed with AES-256-GCM. Saved passwords live here; `browser.db` keeps only a reference. |
| `vault.key`, `vault.key.bak` | `OsKeyProvider` | The vault key, wrapped with Electron `safeStorage`, plus a second copy wrapped with DPAPI on Windows. The key file starts with a prefix that names its format (`wrapped:` or `plain:`); files without a prefix, written by 1.0.0, are still read. |

## Agent platform

`packages/platform` is a library with no Electron dependency. `createPlatform` in `platform.ts` wires its parts together and returns a `Platform` object with `start()` and `stop()`. The desktop app calls it from `startAgentPlatform` with a data directory of its own (`<userData>/platform`), the host `127.0.0.1`, and one extra driver. The default port is 4780; if it is taken, a free port is used.

### REST API

A Fastify server built by `buildApiServer`. Every request passes the guards first: `Host` and `Origin` validation (`api/guards.ts`), API key authentication from request headers (`ApiKeyService`), rate limiting (`RateLimiter`) and the scope check.

Every route definition declares the scope it needs. `assertRouteScopes` runs when the server is built and throws when a route that takes an API key declares none, so the platform does not start with an unguarded route. Checks that depend on the request, such as access to one session or the resources named by a session configuration, are in `api/session-scopes.ts`. `api/authorization-matrix.test.ts` walks every route with one key for each scope. The scopes are listed in [api.md](api.md#scopes).

| Routes | Purpose |
|---|---|
| `/v1/sessions` | Create, list, inspect and end sessions; tags, pages, session tokens. |
| `/v1/sessions/:id/...` (control) | Screenshot, mouse, keyboard, scroll, clipboard, navigation. |
| `/v1/sessions/:id/recordings` | Pause, resume, list, fetch and delete recordings. |
| `/v1/profiles` | Saved session profiles. |
| `/v1/tools/...` | One-shot tools: fetch a page, screenshot, PDF. |
| `/health`, `/v1/openapi.json` | Status and the API description. |

### Session engine and drivers

`SessionEngine` owns the session lifecycle: creation, concurrency limit, idle timeout, recovery after a restart and termination. It does not know how a browser is started; that is the job of a driver implementing the `SessionDriver` interface (`engine/driver.ts`). A driver launches one isolated browsing environment and opens raw DevTools Protocol connections to it.

| Driver | Class | Where the session runs | New contexts |
|---|---|---|---|
| `chromium-proc` | `ChromiumProcDriver` (built in, default) | A separate Chromium-family process with its own user data directory, started with `--remote-debugging-pipe`. | yes |
| `electron-tab` | `ElectronTabDriver` (registered by the desktop app) | A visible tab in a Bonnie window, in its own partition, reached through the per-tab debugger API. | no |

No session browser opens a debugging port. `ChromiumProcDriver` talks to its process over the pipe (`engine/cdp-pipe.ts`). A pipe is one connection, so `CdpMux` (`engine/cdp-mux.ts`) shares it between the platform's own use and the clients of the gateway: it rewrites message ids and keeps the protocol sessions of each client apart. `ElectronTabDriver` filters the commands of its clients against a fixed list of page domains (`services/agent-cdp-policy.ts`).

### CDP gateway

`CdpGateway` is the only way for a client to reach a session's DevTools Protocol endpoint. It checks a session token or an API key, routes the connection to the session's driver, applies the method policy (`gateway/cdp-policy.ts`) to every client message and counts connections for the idle timeout.

- `ws://host/cdp?token=<session token>`, which is what the `cdp_url` of a session holds
- `ws://host/cdp?sessionId=<id>`, with an API key that grants `sessions:cdp` in a header
- `ws://host/cdp/<id>` with an optional `/devtools/browser/...` or `/devtools/page/...` suffix
- `http://host/cdp/<id>/json/version` and `/json/list`, with WebSocket URLs rewritten to point back at the gateway. They carry a session token: the caller's own, or a short-lived one issued for a caller that presented an API key

An API key is read from a header only. The one credential a URL can carry is a session token.

Each client message is parsed, checked and written out again before it is forwarded, so the browser reads exactly what was checked. The policy keeps downloads and file inputs inside the directories of the session, limits navigation to the schemes of web content and refuses a few domains that act on the host. The gateway also bounds the size of a message and the backlog of a client that stopped reading. The behaviour that clients see is in [agent-platform.md](agent-platform.md#what-the-gateway-restricts).

### Live view

`LiveView` serves a page at `/live/<session_id>` and a WebSocket at `/live/<session_id>/ws`. The page shows a screencast of the session's active page. Its `frame-ancestors` policy lets the platform's own origin and the allowed origins embed it. Tokens with the `live_view` scope may also send mouse and keyboard input. It uses only the session's protocol connection, so it behaves the same for both drivers.

### Recording

`RecordingService` records a session through the same protocol connection: screencast frames as a JPEG sequence with a timing index, the console log, and a basic HAR built from network events. When the recording stops, the frames are encoded to MP4 if an `ffmpeg` binary is found (`BONNIE_FFMPEG` or `PATH`); otherwise they are delivered as a Motion JPEG file with a JSON timing file.

### Store and tokens

`Store` is the platform's own SQLite database in the platform data directory: sessions, events, API key hashes, session tokens, profiles and recordings. `SessionTokenService` issues scoped tokens for one session, used by the gateway and the live view in place of the API key.

The WebSocket endpoints share the API's HTTP server. The upgrade handler in `platform.ts` applies the same `Host` and `Origin` rules, then hands the socket to `LiveView` or `CdpGateway` by path.

## A session from start to finish

```mermaid
sequenceDiagram
  participant C as Client
  participant A as REST API
  participant E as SessionEngine
  participant D as Driver
  participant G as CdpGateway
  participant B as Browser (process or tab)

  C->>A: POST /v1/sessions (API key)
  A->>E: create session
  E->>D: launch
  D->>B: start process or open tab
  A-->>C: session details
  C->>G: WebSocket cdp_url (session token)
  G->>D: connect
  D->>B: DevTools Protocol
  C->>B: commands and events, relayed by the gateway
  C->>A: DELETE /v1/sessions/<id>
  A->>E: terminate
  E->>D: close
```

## Boundaries

- Personal browsing and agent sessions do not share a storage partition, a user data directory or a debugging endpoint.
- Platform data lives in `<userData>/platform`; profile data in `<userData>/profiles/<id>`.
- Pages never receive Node.js access. Internal pages get a narrow, named IPC bridge; web pages get only the autofill hooks of the page preload.
- The platform binds to the loopback interface, authenticates every request and checks the scope of every route.
- No browser opens a debugging port: not the application on a personal profile, and not the session browsers.

The shipped executable has its runtime switches fixed at build time (`electronFuses` in `apps/desktop/electron-builder.yml`). [security.md](security.md) goes through them and through the rest of the hardening. The threat model is in [`SECURITY.md`](../SECURITY.md).
