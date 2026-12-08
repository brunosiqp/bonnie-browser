# Security policy

## Supported versions

Only the latest release receives security fixes. The project is at `0.x`; there are no long-term support branches.

## Reporting a vulnerability

Report vulnerabilities privately through GitHub Security Advisories:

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

Bonnie is a desktop browser with a built-in agent platform. The platform lets local automation clients create and drive browser sessions through a REST API and the DevTools Protocol. The model below is a summary; the decision records in `docs/adr/` have the details.

### What is protected

- The owner's personal browsing: history, bookmarks, cookies, saved passwords, open tabs.
- Secrets held in the vault.
- Control of agent sessions: who may create, drive, watch and record them.

### Local API

- The API listens on `127.0.0.1` only. The desktop app passes the loopback address explicitly when it starts the platform. It is not reachable from other machines unless the owner changes the bind address.
- Every request needs an API key, sent as `bonnie-api-key: <key>` or `Authorization: Bearer <key>`. The key is created on first start and kept in a file in the platform data directory. The database stores only SHA-256 hashes of keys.
- The `Host` header must be a loopback name (`127.0.0.1`, `localhost`, `[::1]`) or a name on the configured allow list. This defeats DNS rebinding: a page that resolves its own domain to `127.0.0.1` still sends its own host name and is rejected.
- When a request carries an `Origin` header, the origin must be the platform's own or on the allow list. A web page open in any browser on the machine therefore cannot call the API across origins, even if it has somehow learned the key.
- The WebSocket endpoints (CDP gateway and live view) share the HTTP server and apply the same `Host` and `Origin` rules before the upgrade.
- Requests and session creation are rate limited per API key, and the number of concurrent sessions is capped.

See [ADR 0003](docs/adr/0003-api-authentication-and-compatibility.md).

### Vault

- Vault entries are encrypted with AES-256-GCM, with a random nonce for every sealed value.
- The vault key is random and never stored in clear text. It is wrapped by the operating system: the primary copy through Electron `safeStorage`, and a second copy directly through Windows DPAPI for the current user, used when the primary copy cannot be opened.
- If neither copy can be opened, the unreadable vault files are set aside and a new empty vault is started.
- Known limitation: when the operating system offers no encryption backend (`safeStorage.isEncryptionAvailable()` is false), the key file is written without wrapping, protected by file permissions only. On Windows the backend is DPAPI and is expected to be present; this path matters on systems without a keyring.
- The practical consequence: vault files copied to another machine or another user account cannot be decrypted. Code that already runs as the same Windows user can ask the operating system to unwrap the key; that is outside what the vault defends against.

### Separation between personal browsing and agent sessions

- Personal browsing uses the profile's own persistent storage partition. Private windows use a throwaway in-memory partition.
- The default agent driver, `chromium-proc`, starts every session as a separate Chromium-family process with its own user data directory and a private debugging port bound to `127.0.0.1`.
- The `electron-tab` driver shows a session as a tab inside the Bonnie window. The tab runs in a storage partition created for that session, and clients reach it only through the gateway, which attaches to that single tab.
- The main application does not open a debugging port on its own. (Chromium's `--remote-debugging-port` switch still works when someone starts the app with it; the project's capture and test tools do this on throwaway profiles. Do not start your daily profile that way.) Automation clients never connect to a browser directly; the gateway authenticates each connection with the API key or a session token and routes it to one session.
- Platform data (database, API key file, session profiles, recordings) lives under its own `platform` directory, apart from the personal profile.

See [ADR 0002](docs/adr/0002-session-drivers.md).

### Application hardening

- The interface and every tab run in sandboxed renderers with context isolation and without Node.js integration. `<webview>` attachment is blocked application-wide.
- Internal pages are served from the `bonnie://` scheme with a restrictive Content Security Policy: scripts only from the application itself, no objects, no form submission.
- Commands from the interface are accepted only from the interface view of a known window.

### What is not defended against

- Malware or another program running as the same operating system user. It can read the API key file, ask the operating system to unwrap the vault key and read the profile directory.
- An attacker with physical access to an unlocked session or with administrator rights.
- Pages visited inside an agent session. They are untrusted content, and a script that drives a session can be steered by what the page shows. Session isolation limits the damage to that session; it does not make the content trustworthy. Give sessions only the secrets and profiles they need.
- Recordings and live views. They show whatever the session shows, including anything typed into a page. Frames are not masked by default.
- Session flags that weaken the browser on request, such as disabling web security for one session. They apply to that session only and are the caller's responsibility.
- Flaws in Chromium that are not yet fixed in the bundled Electron release. Updates follow Electron releases.

### Not verified

No independent security audit or penetration test has been carried out. The behaviour described above is covered by the project's own unit and end-to-end tests where practical (for example the `Host` and `Origin` checks and API key handling), but it has not been reviewed by a third party.
