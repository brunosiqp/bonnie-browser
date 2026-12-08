<p align="center">
  <img src="assets/brand/banner.svg" alt="Bonnie Browser" width="100%">
</p>

<p align="center">
  <strong>English</strong> | <a href="README.pt-BR.md">Português (Brasil)</a>
</p>

# Bonnie Browser

Bonnie is a desktop browser for people and for their agents. It is a complete daily browser for Windows with a compact unified toolbar, and it carries a local agent platform inside the same application: an HTTP API on `127.0.0.1:4780`, a DevTools Protocol gateway, a live view, recordings, identities, tasks and webhooks. Automation runs in sessions that never share cookies, history or passwords with your own browsing. The project is open source under the Apache License 2.0.

<p align="center">
  <img src="docs/screenshots/tour.gif" alt="A short tour of Bonnie Browser: browsing, sidebar, start page, settings, dark theme and the agent dashboard" width="880">
</p>

## Screenshots

<table>
  <tr>
    <td width="50%"><img src="docs/screenshots/browser-light.png" alt="Browser window, light theme"><br><sub>Compact unified toolbar, light theme</sub></td>
    <td width="50%"><img src="docs/screenshots/browser-dark.png" alt="Browser window, dark theme"><br><sub>The same window in the dark theme</sub></td>
  </tr>
  <tr>
    <td><img src="docs/screenshots/start-page-light.png" alt="Start page, light theme"><br><sub>Start page with favorites, frequent sites and the privacy report</sub></td>
    <td><img src="docs/screenshots/start-page-dark.png" alt="Start page, dark theme"><br><sub>Start page, dark theme</sub></td>
  </tr>
  <tr>
    <td><img src="docs/screenshots/sidebar-light.png" alt="Sidebar with tabs"><br><sub>Sidebar: tabs, bookmarks, reading list, history and agent sessions</sub></td>
    <td><img src="docs/screenshots/agent-session-dark.png" alt="An agent session in a visible window"><br><sub>An agent session running in a visible window</sub></td>
  </tr>
  <tr>
    <td><img src="docs/screenshots/separate-toolbar-light.png" alt="Separate tab bar layout"><br><sub>Optional layout with a separate tab bar</sub></td>
    <td><img src="docs/screenshots/agent-dashboard-dark.png" alt="Agent platform dashboard"><br><sub>Agent platform dashboard at <code>bonnie://dashboard</code></sub></td>
  </tr>
  <tr>
    <td><img src="docs/screenshots/settings-light.png" alt="Settings page"><br><sub>Settings</sub></td>
    <td></td>
  </tr>
</table>

The pictures are made by a script on a throwaway profile with made-up data. See [Build from source](#build-from-source).

## Features

### Daily browser

- Tabs with pinning, muting, duplication, tab groups, a tab overview and "reopen closed tab". Open tabs are restored on the next start.
- Address field with search and suggestions from history, bookmarks and open tabs. Search engine choice: DuckDuckGo (default), Google, Bing, Brave Search, Startpage.
- Bookmarks, a bookmarks bar, a reading list, history, downloads and find in page.
- Private windows that keep everything in memory and discard it when the window closes.
- Multiple profiles. Each profile has its own history, bookmarks, passwords, cookies and extensions, and opens in its own windows.
- Password manager with autofill. Passwords are encrypted with AES-256-GCM, and the key is protected by your Windows account.
- Ad and tracker blocking with community filter lists that are downloaded to the device, and a privacy report on the start page.
- HTTPS-first navigation with a warning page before an insecure site loads.
- Site permission prompts for camera, microphone, location, notifications and similar requests, with remembered decisions.
- Reader view, picture in picture, a share menu, print, save as PDF and page zoom.
- Inactive tabs are suspended after 30 minutes to free memory. This can be turned off.
- Chrome extensions, with partial API support. See [Limitations](docs/limitations.md).
- Import of bookmarks and history from Chrome and Edge profiles, bookmarks from an HTML file and passwords from a CSV file.
- Update checks against GitHub Releases for the installed version.

### Look and feel

- Compact unified toolbar: tabs and the address field share one line. A layout with a separate tab bar is one click away in Settings.
- Light and dark themes that can follow the system, and eight accent colours.
- Window controls on the left as round buttons (macOS-style window controls) or on the right in the Windows style.
- A sidebar with panels for tabs, bookmarks, the reading list, history and running agent sessions.
- A start page with favorites, frequently visited sites, the privacy report, the reading list and a choice of four built-in backgrounds.
- Internal pages under `bonnie://`: `newtab`, `settings`, `history`, `bookmarks`, `downloads`, `passwords`, `extensions`, `dashboard`, `diagnostics` and `about`.

### Agent platform

- REST API under `/v1`, bound to the loopback interface and protected by an API key, `Host` and `Origin` checks and rate limits.
- Sessions with two drivers: `chromium-proc` starts an isolated Chromium-family process for each session, and `electron-tab` shows the session as a visible tab in a Bonnie window.
- A CDP gateway, so Playwright, Puppeteer and other DevTools Protocol clients connect with one URL.
- A live view page that can be embedded, read-only or interactive, opened with scoped session tokens.
- Recordings: video frames, the console log and a basic HAR for each session.
- Saved session profiles, and identities whose credentials stay in an encrypted vault. Agents and tasks type secrets through `<secret>NAME</secret>` placeholders and never see the values.
- Tasks: versioned step lists with cron schedules, plus an AI agent step. The agent uses model providers you configure with your own key.
- Webhooks signed with the `Bonnie-Signature` header and retried on failure.
- Agent access pairing: an agent asks for a key of its own, and a person approves the request by typing the short code the agent displays.
- Human verification challenges (CAPTCHAs) are detected and handed to a person. They are never solved automatically.
- Three MCP servers (`browser`, `platform`, `docs`), a TypeScript SDK, a Python SDK and the `bonnie` command line client.
- Server mode: the same platform in a single container, without the desktop app.

API route coverage, measured by the contract tool: 140 of 140 reference routes are registered. 137 are implemented and 3 answer `501`. The list is in [docs/api/compatibility.md](docs/api/compatibility.md).

## Install

Bonnie 1.0.0 is built for Windows 11 x64.

1. Open the [releases page](https://github.com/brunosiqp/bonnie-browser/releases) and download one of:
   - `Bonnie-Setup-1.0.0-x64.exe`: the installer. It installs for the current user, needs no administrator rights and checks for updates.
   - `Bonnie-Portable-1.0.0-x64.exe`: a portable build that runs without installing. It does not update itself.
2. Check the download against `SHA256SUMS.txt` from the same release:

   ```powershell
   Get-FileHash .\Bonnie-Setup-1.0.0-x64.exe -Algorithm SHA256
   ```

   The hash must be equal to the line for that file in `SHA256SUMS.txt`.
3. Run the file.

**The installer is not code-signed.** Windows SmartScreen will show a warning such as "Windows protected your PC". If the hash matches, choose "More info" and then "Run anyway". A signed installer is on the [roadmap](docs/roadmap.md).

Cold start takes about 0.7 s on the development machine. A smoke test loaded 12 of 12 public sites.

### Set Bonnie as the default browser

Open Settings (`Ctrl+,`) and, under General, press **Make Default…**. Windows does not allow an application to make itself the default browser, so the button opens the Windows default apps page with Bonnie selected. Confirm the change there.

### Import from other browsers

- **Bookmarks and history from Chrome or Edge:** Settings, section Import, lists the profiles found on the device. "Import Bookmarks and History" reads the bookmarks file and a private copy of the history database.
- **Bookmarks from any browser:** export them to an HTML file in the other browser, then use "Import HTML…" on `bonnie://bookmarks`.
- **Passwords:** export them to a CSV file in the other browser, then use "Import CSV…" on `bonnie://passwords`. Bonnie never reads the password store of another browser. Delete the CSV file afterwards, because it holds the passwords in clear text.

More detail is in [docs/getting-started.md](docs/getting-started.md).

## Quick start for the agent platform

The platform starts with the browser and listens on `http://127.0.0.1:4780`. If the port is taken, a free one is used, and the dashboard shows the address.

1. Open `bonnie://dashboard` (menu, "Agent Dashboard").
2. On the **Connect** tab, copy the API key.
3. Create a session:

   ```sh
   curl -X POST http://127.0.0.1:4780/v1/sessions \
     -H "bonnie-api-key: $BONNIE_API_KEY" \
     -H "content-type: application/json" \
     -d "{}"
   ```

   In Windows PowerShell, call `curl.exe` and put the key in `$env:BONNIE_API_KEY`.

   The answer holds the session `id`, a `cdp_url` for DevTools Protocol clients and a `live_view_url` to watch the session. Both URLs carry session tokens, not the API key.
4. End the session with `DELETE /v1/sessions/<id>`.

To get a visible tab in the Bonnie window instead of an isolated browser process, send `{"browser": {"driver": "electron-tab"}}`.

### TypeScript

```ts
import { Bonnie } from '@bonnie/sdk';
import { chromium } from 'playwright-core';

const bonnie = new Bonnie({ apiKey: process.env.BONNIE_API_KEY });
const session = await bonnie.sessions.create({ browser: { headless: { active: true } } });

const browser = await chromium.connectOverCDP(session.cdp_url);
const page = browser.contexts()[0].pages()[0];
await page.goto('https://example.com');
console.log(await page.title());

await browser.close();
await bonnie.sessions.delete(session.id);
```

### Python

```python
from bonnie import Bonnie

bonnie = Bonnie()  # reads BONNIE_API_KEY
session = bonnie.sessions.create(browser={"headless": {"active": True}})
print(session["cdp_url"], session["live_view_url"])
bonnie.sessions.delete(session["id"])
```

Both SDKs live in this repository and are not published to a package registry in version 1. See [docs/sdk.md](docs/sdk.md).

### MCP client configuration

The installed app ships the command line client. Point an MCP client at it:

```json
{
  "mcpServers": {
    "bonnie-browser": {
      "command": "<install dir>\\resources\\cli\\bonnie.cmd",
      "args": ["mcp", "browser"],
      "env": {
        "BONNIE_API_URL": "http://127.0.0.1:4780",
        "BONNIE_API_KEY": "<your key>"
      }
    }
  }
}
```

The Connect tab of the dashboard prints this block with the real path of your installation. The other two servers start with `["mcp", "platform"]` and `["mcp", "docs"]`. See [docs/mcp.md](docs/mcp.md).

### Server mode

The platform also runs without the desktop app, in one container with headless sessions:

```sh
cd deploy
cp .env.example .env
docker compose up -d --build
```

Settings, exposure and limits are in [deploy/README.md](deploy/README.md).

## Architecture

```mermaid
flowchart LR
  person["Person"]
  clients["Automation clients: SDKs, CLI, MCP servers, Playwright, Puppeteer"]

  subgraph app["Bonnie desktop app"]
    ui["Browser interface: tabs, toolbar, internal pages"]
    profile["Personal profile: history, bookmarks, encrypted vault"]
    subgraph platform["Agent platform"]
      api["REST API on 127.0.0.1:4780"]
      gateway["CDP gateway"]
      live["Live view"]
      engine["Session engine"]
      store["Platform database and vault"]
    end
  end

  proc["Isolated Chromium process: driver chromium-proc"]
  tab["Visible agent tab: driver electron-tab"]

  person --> ui
  ui --> profile
  ui -- "dashboard" --> api
  clients -- "HTTP and API key" --> api
  clients -- "WebSocket" --> gateway
  clients -- "session token" --> live
  api --> engine
  gateway --> engine
  live --> engine
  engine --> store
  engine --> proc
  engine --> tab
```

The desktop app is one Electron application. The agent platform is a library (`packages/platform`) without an Electron dependency, which is why the same code runs in server mode. Personal browsing and agent sessions do not share a storage partition, a user data directory or a debugging endpoint. The full description is in [docs/architecture.md](docs/architecture.md), and the decisions behind it are in [docs/adr/](docs/adr/).

## Build from source

Requirements: Node.js 24 or newer (development happens on 26), pnpm 12 (`corepack enable` picks the pinned version) and Windows 10 or 11 for the desktop app.

```sh
pnpm install
pnpm -r build
pnpm dev
```

Development builds keep their data in a separate directory and do not touch an installed copy.

Tests:

```sh
pnpm -r typecheck
pnpm -r test
pnpm --filter @bonnie/e2e e2e
```

Screenshots and the animation in this README are reproducible. Build first, then:

```sh
node tools/capture/screens.mjs
node tools/capture/demo-gif.mjs
```

Release artifacts (installer, portable build, update manifest, SBOM and `SHA256SUMS.txt`) are written to `release/` by:

```sh
node tools/release/build-release.mjs
```

[CONTRIBUTING.md](CONTRIBUTING.md) covers the repository layout, code style, commits and pull requests.

## Documentation

| Document | Content |
|---|---|
| [docs/getting-started.md](docs/getting-started.md) | Install, default browser, import, profiles, keyboard shortcuts |
| [docs/agent-platform.md](docs/agent-platform.md) | Sessions, drivers, gateway, live view, recordings, identities, tasks, webhooks |
| [docs/api.md](docs/api.md) | Authentication, errors, rate limits |
| [docs/api/openapi.json](docs/api/openapi.json) | OpenAPI description of every route |
| [docs/api/compatibility.md](docs/api/compatibility.md) | Route coverage matrix |
| [docs/sdk.md](docs/sdk.md) | TypeScript and Python SDKs |
| [docs/mcp.md](docs/mcp.md) | The three MCP servers and their tools |
| [docs/cli.md](docs/cli.md) | The `bonnie` command |
| [deploy/README.md](deploy/README.md) | Server mode with Docker Compose |
| [docs/architecture.md](docs/architecture.md) | How the parts fit together |
| [docs/adr/](docs/adr/) | Architecture decision records |
| [docs/limitations.md](docs/limitations.md) | Known limitations of version 1 |
| [docs/roadmap.md](docs/roadmap.md) | Ideas for later versions |
| [examples/](examples/README.md) | TypeScript, Python and MCP examples |
| [CHANGELOG.md](CHANGELOG.md) | Release notes |

## Limitations

Version 1 has known gaps. The main ones: the installer is not code-signed; DRM-protected video does not play; passkey support is partial; extension support is partial; server mode is a single container; macOS and Linux builds are not produced. Read [docs/limitations.md](docs/limitations.md) before relying on Bonnie for something important.

## Security

The API key gives control of agent sessions, so treat it like a password. The threat model and the way to report a vulnerability privately are in [SECURITY.md](SECURITY.md). No independent security audit has been carried out.

## License

Bonnie Browser is licensed under the [Apache License 2.0](LICENSE). Notices for bundled dependencies are in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md). The icon and the banner are original work released with the project.
