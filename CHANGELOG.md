# Changelog

All notable changes to Bonnie Browser are recorded in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project follows [Semantic Versioning](https://semver.org/spec/v2.0.0.html). All workspace projects share one version number.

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

[1.0.0]: https://github.com/brunosiqp/bonnie-browser/releases/tag/v1.0.0
