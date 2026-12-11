# Security policy

## Supported versions

Only the latest release receives security fixes. There are no long-term support branches.

## Reporting a vulnerability

Private vulnerability reporting is enabled on the repository. Report vulnerabilities there, through GitHub Security Advisories:

1. Go to <https://github.com/brunosiqp/bonnie-browser/security/advisories/new> (repository page, **Security** tab, **Report a vulnerability**).
2. Describe the problem, the affected version and operating system, and the steps to reproduce it. A proof of concept helps.
3. Say whether you want to be credited in the advisory.

Do not open a public issue, discussion or pull request for a security problem, and do not include real credentials, API keys or personal data in a report.

What to expect: the report is read and answered in the advisory thread, where the fix and the disclosure date are also coordinated. This is a small project without a guaranteed response time and without a bug bounty. Please allow reasonable time for a fix before publishing details.

### In scope

- The desktop application and everything under `apps/` and `packages/` in this repository.
- The local REST API, the CDP gateway, the live view and the recording service.
- The installer and the update mechanism.

### Out of scope

- Vulnerabilities in Chromium, Electron or Node.js themselves. Report those upstream. A report is welcome here when a released Bonnie version ships an outdated Electron with a known, exploitable flaw.
- Attacks that require an attacker who already runs code as the same operating system user, or who has administrator rights on the machine (see the threat model).
- Problems that only appear after the user changes a default that this document describes as protective, such as binding the API to a non-loopback address.

## Threat model

Bonnie is a desktop browser with a built-in agent platform. The platform lets local automation clients create and drive browser sessions through a REST API and the DevTools Protocol. The model below is a summary. [docs/security.md](docs/security.md) describes the hardening in detail, and the decision records in `docs/adr/` explain the structure.

### What is protected

- The owner's personal browsing: history, bookmarks, cookies, saved passwords, open tabs.
- Secrets held in the vault.
- Control of agent sessions: who may create, drive, watch and record them.

### Local API

- The API listens on `127.0.0.1` only. The desktop app passes the loopback address explicitly when it starts the platform. It is not reachable from other machines unless the owner changes the bind address.
- Every request needs an API key, sent in a header: `bonnie-api-key: <key>`, `Authorization: Bearer <key>` or the alias `anchor-api-key: <key>`. A key in a URL is not accepted. The key is created on first start and kept in a file in the platform data directory. The database stores only SHA-256 hashes of keys.
- Authorization is deny by default. Every route declares the scopes it needs, and the platform does not start with a route that declares none. Access to a running session has three levels: `sessions:view`, `sessions:interact` and `sessions:cdp`. A DevTools Protocol connection needs `sessions:cdp` or a `cdp` session token and is full control of that one session. A session token cannot be used for another session.
- The `Host` header must be a loopback name (`127.0.0.1`, `localhost`, `[::1]`) or a name on the configured allow list. This defeats DNS rebinding: a page that resolves its own domain to `127.0.0.1` still sends its own host name and is rejected.
- When a request carries an `Origin` header, the origin must be the platform's own or on the allow list. A web page open in any browser on the machine therefore cannot call the API across origins, even if it has somehow learned the key.
- The WebSocket endpoints (CDP gateway and live view) share the HTTP server and apply the same `Host` and `Origin` rules before the upgrade.
- Requests and session creation are rate limited per API key, routes that take no key are rate limited by remote address, and the number of concurrent sessions is capped.
- The live view can be framed only by the platform's own origin and by origins on the allow list.

See [ADR 0003](docs/adr/0003-api-authentication-and-compatibility.md) and [docs/security.md](docs/security.md#the-local-api).

### Vault

- Vault entries are encrypted with AES-256-GCM, with a random nonce for every sealed value.
- The vault key is random and never stored in clear text. It is wrapped by the operating system: the primary copy through Electron `safeStorage`, and a second copy directly through Windows DPAPI for the current user, used when the primary copy cannot be opened.
- If neither copy can be opened, the unreadable vault files are set aside and a new empty vault is started.
- Known limitation: when the operating system offers no encryption backend (`safeStorage.isEncryptionAvailable()` is false), the key file is written without wrapping, protected by file permissions only. On Windows the backend is DPAPI and is expected to be present; this path matters on systems without a keyring. The key file names its own format, the key is wrapped as soon as a backend is available, and the Passwords page says when the key is unprotected or when the vault had to be started over.
- The practical consequence: vault files copied to another machine or another user account cannot be decrypted. Code that already runs as the same Windows user can ask the operating system to unwrap the key; that is outside what the vault defends against.

### Separation between personal browsing and agent sessions

- Personal browsing uses the profile's own persistent storage partition. Private windows use a throwaway in-memory partition.
- The default agent driver, `chromium-proc`, starts every session as a separate Chromium-family process with its own user data directory. The platform drives it over a pipe that only the platform process holds. The session browser opens no debugging port.
- The `electron-tab` driver shows a session as a tab inside the Bonnie window. The tab runs in a storage partition created for that session, and clients reach it only through the gateway, which attaches to that single tab and accepts a fixed list of page-level protocol domains.
- The main application opens no debugging port. An installed build refuses the debugging switches of Chromium and of the runtime on the profiles kept in its default data directory. The Chromium switches work only with an explicit profile directory outside it, which is how the project's capture and test tools drive throwaway profiles; the runtime inspector is switched off in the shipped executable altogether.
- Automation clients never connect to a browser directly. The gateway authenticates each connection with a session token, or with an API key sent in a header, and routes it to one session. It keeps a connection inside that session: downloads and file inputs stay in the directories of the session, navigation is limited to the schemes of web content, and methods that act on the host are refused.
- Popup windows opened by a page always show a read-only address strip, in personal browsing and in agent sessions, and the number of windows a page can open is capped.
- Platform data (database, API key file, session profiles, recordings) lives under its own `platform` directory, apart from the personal profile.

See [ADR 0002](docs/adr/0002-session-drivers.md).

### Application hardening

- The interface and every tab run in sandboxed renderers with context isolation and without Node.js integration. `<webview>` attachment is blocked application-wide.
- Internal pages are served from the `bonnie://` scheme with a restrictive Content Security Policy: scripts only from the application itself, no objects, no form submission.
- Commands from the interface are accepted only from the interface view of a known window.
- Web content cannot navigate to `bonnie://` pages.
- The shipped executable has its runtime switches fixed: no options from the environment, no inspector, the application loaded only from its archive, and the archive checked for integrity.
- Store extensions are installed only after their CRX3 signature has been verified.
- Downloads on Windows carry the internet origin mark, so the checks of Windows apply before a file is opened.
- The Electron version is watched daily, with a goal of 3 days from an Electron security release to a Bonnie release. See [docs/ops/chromium-patches.md](docs/ops/chromium-patches.md).

[docs/security.md](docs/security.md) goes through the Electron security checklist item by item.

### What is not defended against

- Malware or another program running as the same operating system user. It can read the API key file, ask the operating system to unwrap the vault key and read the profile directory.
- An attacker with physical access to an unlocked session or with administrator rights.
- Pages visited inside an agent session. They are untrusted content, and a script that drives a session can be steered by what the page shows. Session isolation limits the damage to that session; it does not make the content trustworthy. Give sessions only the secrets and profiles they need.
- Recordings and live views. They show whatever the session shows, including anything typed into a page. Frames are not masked by default.
- Session flags that weaken the browser on request, such as disabling web security for one session. They apply to that session only and are the caller's responsibility.
- Flaws in Chromium that are not yet fixed in the bundled Electron release. Updates follow Electron releases.
- A replaced executable. The builds are not code-signed, so Windows cannot vouch for the publisher. Check downloads against `SHA256SUMS.txt`.

### Not verified

No independent security audit or penetration test has been carried out. The behaviour described above is covered by the project's own unit and end-to-end tests where practical (for example the `Host` and `Origin` checks and API key handling), but it has not been reviewed by a third party.
