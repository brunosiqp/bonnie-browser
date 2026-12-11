# Changelog

All notable changes to Bonnie Browser are recorded in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project follows [Semantic Versioning](https://semver.org/spec/v2.0.0.html). All workspace projects share one version number.

## [1.0.1] - 2026-12-11

A security and hardening release. Everyone on 1.0.0 should update. The installed version updates itself; the portable build has to be downloaded again.

### Security

- Every API route declares the scopes it needs, and a route without a declaration is refused: the platform does not start with one, and a test in CI checks every route against every scope. See [docs/api.md](docs/api.md#scopes).
- Access to a running session has three levels, each including the one before it: `sessions:view`, `sessions:interact` and `sessions:cdp`. A DevTools Protocol connection is full control of that session and needs `sessions:cdp`. Keys that carry `sessions:control` from 1.0.0 keep working and hold all three.
- New scopes `system:read` and `events:read`. A session configuration that uses a stored profile, identity, extension, volume or integration needs the scope of that resource as well.
- A session token is valid for its own session only, on the REST routes, the gateway and the live view.
- Popup windows always carry a read-only address strip with the origin and a security indicator. No `window.open` feature hides it. This applies to personal browsing and to agent sessions alike.
- A page may have at most 5 popup windows open at a time and may open at most 10 tabs or popups in 10 seconds. Further requests are blocked and announced once.
- Session browsers are driven over a pipe and open no debugging port. DevTools Protocol access from outside exists only through the authenticated gateway.
- The API key is accepted in request headers only, never in a URL. The discovery documents of the gateway (`/json/version`, `/json/list`) answer with URLs that carry a short-lived session token.
- The gateway applies a method policy to DevTools Protocol clients: downloads stay in the directory of the session, file inputs take files from the session directories only, navigation is limited to the schemes web content can have, and a few protocol domains that act on the host instead of the session are refused. See [docs/agent-platform.md](docs/agent-platform.md#what-the-gateway-restricts).
- The gateway limits the size of a message and the backlog it keeps for a client that stopped reading.
- Extensions installed from the store are verified before they are installed: the CRX3 signatures, the extension ID and the store's publisher key. A package without a valid signature is refused. Copies installed by 1.0.0 are not loaded until a verified copy has replaced them.
- Downloads on Windows carry the internet origin mark (`Zone.Identifier`, `ZoneId=3`), so SmartScreen and Office Protected View apply to them. Downloads from private windows and agent sessions are marked without their address and stay out of the downloads history.
- A downloaded program is not started from the downloads list: its folder is shown instead.
- The shipped executable takes no runtime options from the environment, opens no inspector on request, loads the application only from its archive and checks the integrity of that archive. An installed build refuses debugging switches on the profiles kept in its default data directory.
- Web content cannot navigate to `bonnie://` pages, in tabs and in popups.
- A page entering full screen is named in a notice that says how to leave, and pages cannot capture the keyboard.
- Routes that take no API key are rate limited by remote address, with a smaller limit on filing agent access requests.
- The live view can be framed only by the platform's own origin and by origins on the allow list.
- Windows helper programs are started from the system directory by their full path.
- Electron 45.7.0.
- New page [docs/security.md](docs/security.md): the Electron security checklist item by item, the protections of the local API and the known limits.

### Added

- A fourth MCP server, `site-actions`, with the tools `find_site_actions`, `get_site_action`, `run_site_action` and `get_site_action_run`. See [docs/mcp.md](docs/mcp.md#site-actions).
- The header `anchor-api-key` is accepted as an alias of `bonnie-api-key`.
- The compatibility matrix rates every reference route on three levels: registered, implemented and validated by schema. Of 140 reference routes, 140 are registered, 137 are implemented, 3 answer `501` with the reason given, and 73 are validated by schema with the reference client libraries run against a local platform. See [docs/api/compatibility.md](docs/api/compatibility.md).
- The portable build looks for a newer version, announces it and leads to the download page.
- A test in CI on Windows installs the previous release, lets it update to the new build and checks that it restarts on the new version. A download with a wrong checksum has to be refused.
- The Python SDK tests and the Python examples run in CI on Linux, against a local fake server and against a running platform.
- A test of the agent file upload from end to end as `multipart/form-data`. The limit is 100 MiB for one file.
- A daily workflow that watches Electron releases and opens an issue when a patch is due, and a runbook with a goal of 3 days from an Electron security release to a Bonnie release. See [docs/ops/chromium-patches.md](docs/ops/chromium-patches.md).
- New page [docs/performance.md](docs/performance.md): start time, memory and idle CPU next to Microsoft Edge and Google Chrome on the same machine.
- A note about the state of the vault on the Passwords page when the vault was started over or its key is stored without operating system protection.

### Changed

- **Gateway URLs of the form `?apiKey=<key>` no longer work.** Connect with the `cdp_url` of the session, or send the key in a header together with `?sessionId=<id>`.
- **The `file_path` returned by a session upload is relative to the session**, for example `uploads/report.pdf`. That is the path `DOM.setFileInputFiles` takes through the gateway.
- **Downloads of a session are fetched with `GET /v1/sessions/{id}/downloads`.** The path a DevTools Protocol client asks for is replaced by the directory of the session, so Playwright `download.path()` does not point at a file the client can read.
- Agent access requests that name no scopes get `sessions:read`, `sessions:write`, `sessions:cdp` and `tools:use`.
- Embedding the live view in a page on another origin needs that origin on the allow list (`BONNIE_ALLOWED_ORIGINS`).
- The `actions` resource of both SDKs uses `/v1/site-actions`: actions are addressed by their id and run inside an existing session.
- Paths with a trailing slash are accepted on every route.
- The vault key file names its format with a prefix. Files written by 1.0.0 are read as before.
- `BONNIE_UPDATE_URL` is honoured by an installed build only when it points at the same machine.
- Dependabot raises alerts and opens no pull requests.

### Fixed

- Popup windows show where their content comes from. A blank popup shows the origin of the page that opened it, with a neutral indicator.
- An update is installed when the installed version quits, and the next start runs the new version. This step is now tested.
- The address field and HTTPS-first navigation recognise a local address by its exact host name.

## [1.0.0] - 2026-12-08

First public release. Everything below is new, so the entries are grouped by area.

### Added

#### Browser

- Desktop browser for Windows 11 x64 built on Electron, with sandboxed renderers, context isolation and no Node.js access for pages.
- Tabs with pinning, muting, duplication, tab groups, a tab overview, "reopen closed tab" and "move to new window". Open tabs are restored on the next start.
- Address field that tells addresses from searches, with suggestions from history, bookmarks and open tabs. Search engines: DuckDuckGo (default), Google, Bing, Brave Search and Startpage.
- Profile database for history, bookmarks, downloads, passwords, site settings and session state.
- Bookmarks with a bookmarks bar, a reading list, and import and export as an HTML file.
- Import of bookmarks and history from Chrome and Edge profiles. Import of passwords from a CSV file.
- Password manager with autofill and capture on sign-in forms.
- Private windows with in-memory storage.
- Multiple profiles, each with its own data directory and its own application instance.
- Download manager with open, show in folder and cancel.
- Site permission prompts with remembered decisions; private windows never store a decision.
- Ad and tracker blocking with filter lists fetched at run time, and a privacy report on the start page.
- HTTPS-first navigation with a warning page for sites without HTTPS.
- Reader view, picture in picture, a share menu, print, save as PDF, page zoom and find in page.
- Suspension of tabs that have been inactive for 30 minutes.
- Chrome extensions: install from a store address or extension ID, or load an unpacked folder. API support is partial.
- Registration as a browser with Windows, and a "Make Default…" button in Settings that opens the Windows default apps page.
- Update checks and downloads from GitHub Releases for the installed version.
- Installer and portable build for Windows x64, with an update manifest, a CycloneDX SBOM and a `SHA256SUMS.txt` file written by the release script.
- Diagnostics page with memory use, processes, platform status and the recent log.

#### Interface

- Compact unified toolbar with tabs and the address field on one line, and an optional layout with a separate tab bar.
- Page titles on compact tabs.
- Light and dark themes that can follow the system, with eight accent colours.
- Window controls on the left as round buttons (macOS-style window controls) or on the right in the Windows style.
- Sidebar with panels for tabs, bookmarks, the reading list, history and agent sessions.
- Start page with favorites, frequently visited sites, the privacy report, the reading list and a choice of backgrounds.
- Internal pages under `bonnie://`: `newtab`, `settings`, `history`, `bookmarks`, `downloads`, `passwords`, `extensions`, `dashboard`, `diagnostics` and `about`.
- Keyboard shortcuts for tabs, navigation, zoom, the sidebar and the internal pages.
- Original icon, banner and colour palette.

#### Agent platform

- Platform library without an Electron dependency: session engine, REST API under `/v1`, CDP gateway, live view, recording and profiles.
- Two session drivers: `chromium-proc`, an isolated Chromium-family process for each session, and `electron-tab`, a visible tab in a Bonnie window.
- Session configuration schema shared by sessions, batches and tasks, with idle and maximum duration limits and a cap on concurrent sessions.
- Scoped session tokens for the gateway and the live view, with expiry, single use and an IP allow list.
- Recordings with screencast frames, the console log and a basic HAR. MP4 output when `ffmpeg` is available, Motion JPEG otherwise.
- Applications, auth flows and identities, with credentials and browser state in an encrypted vault, a login executor, locally computed one-time codes and an audit trail.
- Page driver with element location, secret-aware typing through `<secret>NAME</secret>` placeholders and on-screen concealment while a secret is typed.
- Browsing agent with pluggable model providers that the owner configures with their own key, in two wire formats, plus a mock provider for tests.
- Requests for human intervention from the agent. Human verification challenges are detected and handed to a person.
- Tasks: versioned definitions, a step runner, a code sandbox, stored site actions and five-field cron schedules evaluated in UTC.
- Webhooks with HMAC-SHA256 signatures in the `Bonnie-Signature` header, retries, secret rotation and a test delivery.
- Events, session batches, volumes, session uploads and downloads, session extensions, certificates and integrations.
- Agent access pairing: an agent asks for a scoped key and a person approves the request by typing a short user code.
- Rate limiting for each API key. `429` answers carry `Retry-After` for rate limits and omit it for concurrency limits.
- OpenAPI description served at `/v1/openapi.json` and exported to `docs/api/openapi.json`.
- Route coverage matrix in `docs/api/compatibility.md`: 140 of 140 reference routes registered, 137 implemented and 3 answering `501`.
- Agent platform running inside the desktop app on `127.0.0.1:4780`, with a dashboard at `bonnie://dashboard` for sessions, connection details, the agent, access requests, tasks, identities, webhooks and profiles.

#### Clients

- TypeScript SDK (`@bonnie/sdk`) with typed resources, typed errors, retries, timeouts and a webhook signature check.
- Python SDK (`bonnie`) on the standard library only, with typed errors, retries and a webhook signature check.
- Command line client `bonnie` for sessions, profiles, tasks, `serve` and `mcp`, bundled with the installed app.
- Three MCP servers over standard input and output: `browser` (10 tools), `platform` (23 tools) and `docs` (4 tools).
- Examples in TypeScript and Python, and an MCP client configuration.

#### Server mode

- Container image, Docker Compose file and smoke test that run the platform without the desktop app, with headless sessions.
- One container with one volume: SQLite for metadata and queues, the file system for artifacts.
- Port published on the loopback interface of the host; `BONNIE_ALLOWED_HOSTS` and `BONNIE_ALLOWED_ORIGINS` for use behind a reverse proxy.
- Container runs as an unprivileged user with every capability dropped and `no-new-privileges` set.

#### Security

- API bound to the loopback interface, with an API key required on every request and only SHA-256 hashes of keys in the database.
- `Host` and `Origin` validation on HTTP requests and WebSocket upgrades, against DNS rebinding and cross-site requests.
- Vault sealed with AES-256-GCM. The vault key is wrapped by the operating system and stays recoverable after a crash.
- Platform vaults for identity credentials and provider keys protected the same way inside the desktop app.
- Separate storage for personal browsing, private windows and agent sessions. Agent sessions cannot reach internal pages, autofill, local files or other protocol targets.
- Outbound request guard for platform features that fetch URLs given by callers.
- Restrictive Content Security Policy on internal pages, and `<webview>` attachment blocked application-wide.
- Security policy with a threat model, a third-party notices file and a release gate for commit authorship, brand material and secrets.

### Known limitations

The installer is not code-signed, DRM-protected video does not play, passkey and extension support are partial, server mode is a single container, and macOS and Linux builds are not produced. The full list is in [docs/limitations.md](docs/limitations.md).

[1.0.1]: https://github.com/brunosiqp/bonnie-browser/compare/v1.0.0...v1.0.1
[1.0.0]: https://github.com/brunosiqp/bonnie-browser/releases/tag/v1.0.0
