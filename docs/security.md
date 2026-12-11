# Security

This page describes how Bonnie Browser 1.0.1 is hardened: the Electron security checklist item by item, the protections of the local API, and the limits that exist by design. It is a description of what is protected. The threat model and the way to report a vulnerability are in [SECURITY.md](../SECURITY.md).

The content comes from a review of the project's own code by the project itself. No independent audit or penetration test has been carried out.

## Electron security checklist

The Electron project publishes a list of 20 security recommendations for applications. The table goes through them in the same order. "Met" means that the recommendation holds for every window and view of the application. "Met with a note" means that it holds, with a detail worth knowing.

| # | Recommendation | Status | How Bonnie meets it |
|---:|---|---|---|
| 1 | Load only secure content | Met with a note | A browser has to load what its user asks for. Navigation is HTTPS-first: a site without HTTPS loads only after a warning page. The interface and the internal pages are loaded from the application itself, never from the network. |
| 2 | No Node.js integration for remote content | Met | Every view is created with `nodeIntegration: false`: the interface, tabs, popups, the popup address strip and the full screen notice. |
| 3 | Context isolation | Met | `contextIsolation: true` on every view. |
| 4 | Process sandboxing | Met | `sandbox: true` on every view. No renderer runs outside the sandbox. |
| 5 | Handle permission requests | Met with a note | Every session has a permission request handler and a permission check handler: the personal profile, private windows and agent sessions. Camera, microphone, location, notifications and similar requests ask the person, and the answer is remembered for the site (never in a private window). Full screen is granted without a prompt, and the browser then names the site and says that Esc leaves it. Keyboard lock is never granted, so a page cannot take Esc away. |
| 6 | Do not disable `webSecurity` | Met | The application never disables it. A caller of the agent platform can ask for it to be off in one `chromium-proc` session, which is a separate browser process; that affects that session only. |
| 7 | Content Security Policy | Met with a note | Internal pages are served with a policy in the response header: scripts only from the application, no objects, no form submission, connections only to the application. The interface and the popup address strip carry a policy of their own with scripts only from the application. All three allow inline styles, which the interface uses for layout. |
| 8 | Do not enable `allowRunningInsecureContent` | Met | Never set. |
| 9 | Do not enable experimental features | Met | Never set. |
| 10 | Do not use `enableBlinkFeatures` | Met | Never set. |
| 11 | `<webview>`: no `allowpopups` | Not applicable | Bonnie does not use `<webview>`. The tag is off in every view, and attaching one is blocked application-wide. |
| 12 | `<webview>`: verify options | Not applicable | As above. Tabs are `WebContentsView` objects created by the main process with fixed options. |
| 13 | Limit navigation | Met | The interface view and the popup address strip cannot navigate anywhere. Web content cannot navigate to `bonnie://` pages, in tabs and in popups: those pages are reached from the address field, the menus and other internal pages only. Agent tabs are limited to web addresses. |
| 14 | Limit new windows | Met | Every view has a window open handler. A request becomes a tab, or a popup window that always shows its address strip; the page decides only the size and the position. One page may have 5 popup windows open at a time and may open 10 tabs or popups in 10 seconds. |
| 15 | No `shell.openExternal` with untrusted content | Met with a note | Pages cannot call it. It is used from menu commands that a person chooses: "Open in Default System Browser" for `http` and `https` addresses, sharing by e-mail, and the Windows default apps page. A downloaded program is not started from the downloads list; its folder is shown instead. |
| 16 | Use a current Electron | Met | Electron 45.7.0, pinned to an exact version. A daily workflow compares the version in use with the published releases and opens an issue when a patch is due. The goal is a Bonnie release within 3 days of an Electron security release. See [ops/chromium-patches.md](ops/chromium-patches.md). |
| 17 | Validate the sender of IPC messages | Met | Interface commands are accepted only from the interface view of a known window. The page bridge accepts messages only from the main frame of a `bonnie://` page in a personal window. Autofill works with the origin of the sending frame; popups and agent tabs are excluded, and private windows never save a password. |
| 18 | Prefer custom protocols to `file://` | Met with a note | Internal pages use the custom `bonnie://` scheme. The toolbar interface and the popup address strip are loaded from files inside the application archive. They cannot navigate, and the archive is checked for integrity (see item 19). |
| 19 | Check the fuses | Met with a note | See the next section. |
| 20 | Do not expose Electron APIs to web content | Met | Preload scripts expose a small set of named functions through the context bridge. Web pages get only the autofill hooks; the wider bridge is given to `bonnie://` pages only. No preload hands out `ipcRenderer` or another Electron object. |

### Fuses

Fuses are switches of the Electron runtime that are fixed in the shipped executable and cannot be changed afterwards by an environment variable or a command line argument. They are set in `apps/desktop/electron-builder.yml`.

| Fuse | Value | Effect |
|---|---|---|
| `enableNodeOptionsEnvironmentVariable` | off | The runtime takes no options from the `NODE_OPTIONS` environment variable. |
| `enableNodeCliInspectArguments` | off | The runtime opens no inspector when started with `--inspect` and similar arguments. |
| `onlyLoadAppFromAsar` | on | The application is loaded only from its archive. |
| `enableEmbeddedAsarIntegrityValidation` | on | The content of the archive is checked against a hash stored in the executable. |
| `runAsNode` | on (kept) | The bundled command line client (`resources/cli/bonnie.cmd`) and the code sandbox of the agent platform run on the application's own runtime. |
| `grantFileProtocolExtraPrivileges` | on (kept) | The interface is loaded from files of the archive. |

A check in CI starts the packaged build and confirms that it opens no inspector, with the arguments and with the environment variable.

### Debugging endpoints

- The application opens no debugging port. An installed build refuses the Chromium debugging switches on the profiles kept in its default data directory. They work only together with an explicit profile directory outside it, which is how the project's tests and capture tools drive the application on throwaway profiles. A check in CI confirms both halves.
- Session browsers of the agent platform are driven over a pipe and open no debugging port either. DevTools Protocol access from outside exists only through the gateway, described below.

### Popups, full screen and downloads

- A popup window always shows a read-only address strip with the origin of its content and a security indicator. The strip is drawn by the browser from the parsed address, with international host names in their ASCII form. A blank popup shows the origin of the page that opened it, with a neutral indicator. The title of the window starts with the origin.
- A page that enters full screen is named in a notice drawn by the browser, with the way out.
- On Windows, every completed download carries the internet origin mark (`Zone.Identifier`, `ZoneId=3`). SmartScreen, Office Protected View and other programs that read the mark apply their own checks before the file is opened. When the mark cannot be written, the download is shown with a warning. Downloads from private windows and from agent sessions are marked without their address, and they are not listed in the downloads history.

### Extensions

An extension installed from the store address or by its ID is verified before anything is unpacked: every signature in the CRX3 package must be valid, the package must be the extension that was asked for, and it must carry the signature of the store's publisher key. A package that fails is refused. Copies that 1.0.0 installed without this check are not loaded; a verified copy replaces them when the store can be reached. "Load Unpacked…" loads a folder that the person chooses and is not covered by a signature.

## The local API

The agent platform listens on `http://127.0.0.1:4780`. Any program on the computer can open a connection to that address, and so can a web page in any browser, by asking its browser to send a request. These are the protections.

### Binding and authentication

- The server binds to the loopback interface. It is not reachable from other machines unless the owner changes the bind address.
- Every request needs an API key in a header: `bonnie-api-key`, `Authorization: Bearer` or the alias `anchor-api-key`. A key in a URL is not accepted, so the key does not end up in browser histories, proxy logs or referrers.
- Keys and session tokens are random values of 256 bits. The database stores only their SHA-256 hashes.
- Authorization is deny by default. Every route declares its scopes, the platform does not start with a route that declares none, and a test walks every route with every scope. A session token works for its own session only. See [api.md](api.md#scopes).

### Host validation

The `Host` header of every request must be a loopback name (`127.0.0.1`, `localhost`, `[::1]`) or a name on the allow list. A request addressed to any other name is answered with `403` before anything else happens. This protects against DNS rebinding: a site that points its own domain at `127.0.0.1` still sends its own name in the header.

### Origin validation, CORS and preflight

- A request that carries an `Origin` header is accepted only when the origin is the platform's own or one on the allow list. Any other origin, including the opaque origin `null`, is answered with `403` before authentication and before any route runs.
- This check covers preflight requests too. A preflight from an origin that is not allowed gets `403` and no CORS headers, so the browser never sends the real request.
- `Access-Control-Allow-Origin` is sent only to an origin that passed the check, and names that origin. The API never sends `Access-Control-Allow-Credentials`.
- The allow lists are empty in the desktop app. In practice a web page cannot call the API, whether or not it knows the key.

### WebSocket endpoints

The gateway (`/cdp`) and the live view (`/live/<id>/ws`) share the HTTP server. The same `Host` and `Origin` checks run before the upgrade, and an unknown path is answered with `404`. Browsers do not apply CORS to WebSocket connections, which is why the origin is checked by the server.

### The dashboard and CSRF

`bonnie://dashboard` does not talk to the API over HTTP. It uses the internal page bridge, and the main process passes its requests to the API server inside the application. There is no cookie and no ambient credential that a browser would attach to a request made by another site, so there is nothing for a cross-site request to ride on: a request without the key in a header is refused. The dashboard shows the API key so that the owner can copy it; the key is not kept in web storage.

### Internal pages

- `bonnie://` pages are out of reach of web sites. A site cannot navigate to them, in a tab or in a popup, and cannot call their bridge: the bridge accepts messages only from the main frame of an internal page.
- Agent sessions cannot open `bonnie://` pages or local files, on either driver, and have no access to autofill or to the personal profile.
- Internal pages are served with a restrictive Content Security Policy.

### The DevTools Protocol gateway

A DevTools Protocol connection is full control of one session, and it needs a `cdp` session token or the scope `sessions:cdp`. The gateway keeps that control inside the session: downloads and file inputs stay in the directories of the session, navigation is limited to the schemes of web content, and a few protocol domains that act on the host are refused. The discovery documents answer with a short-lived session token, never with the API key. See [agent-platform.md](agent-platform.md#what-the-gateway-restricts).

### Secrets in logs, recordings and screenshots

- API keys and session tokens are looked up by their hash, and signed URLs and poll tokens are compared in constant time. The API server keeps no request log, and the API key is never part of a URL.
- Identity credentials and provider keys live in the encrypted vault. The API never returns them.
- An agent or a task types a secret through a placeholder, `<secret>NAME</secret>`. The value is put in at the moment of typing, the field is concealed on screen while it is typed, and the value is replaced by the placeholder in everything the agent or the task reports.
- The HAR of a recording leaves out the `Cookie`, `Set-Cookie`, `Authorization` and `Proxy-Authorization` headers, and credentials in addresses are removed. The password of a proxy is masked in session answers.
- A download from a private window or an agent session is not written to the downloads history of the profile.
- The limit: recordings, live views and screenshots show what the session shows. Content that a page displays is not masked. See [limitations.md](limitations.md).

### Rate limits

- Requests with a key are limited for each key: 1200 requests a minute and 60 session creations a minute.
- Routes that take no key are limited by remote address: 600 requests a minute, and 10 new agent access requests a minute.
- The number of concurrent sessions is capped, 10 by default.

### Live view framing

The live view page is served with a `frame-ancestors` policy. It can be embedded by the platform's own origin and by origins on the allow list (`BONNIE_ALLOWED_ORIGINS`). Other pages cannot put it in a frame. Its script runs under a policy with a fresh nonce for each answer, and access always needs a session token of that session.

### Outbound requests

Platform features that fetch a URL given by a caller pass an outbound request guard. A model provider on this computer or on a private network has to be allowed explicitly with `allow_private_network`.

## Known limits

These hold by design in 1.0.1. They are limits of the model, not open defects.

- **Programs under the same Windows account.** A program that already runs as the same user can read the API key file and the profile directory and can ask Windows to unwrap the vault key. The platform does not defend against it. See the threat model in [SECURITY.md](../SECURITY.md).
- **The builds are not code-signed.** Windows cannot show a verified publisher, and SmartScreen warns before the installer runs. The integrity check of the application archive protects against a changed archive, not against a replaced executable. Check downloads against `SHA256SUMS.txt`. Code signing is on the [roadmap](roadmap.md).
- **Loopback callers share one rate-limit bucket.** The limits on routes without a key count by remote address, and every local program has the same loopback address. One program that uses up the limit slows the others down for the rest of the minute.
- **`sessions:cdp` is full control of a session.** There is no finer permission inside a DevTools Protocol connection.
- **`runAsNode` stays on.** The bundled command line client and the code sandbox need it.
- **Unpacked extensions are not verified.** A folder loaded with "Load Unpacked…" is trusted because the person chose it.
- **Without an operating system encryption backend, the vault key is protected by file permissions only.** On Windows the backend is present. When it is missing, the Passwords page says so.
- **Pages can steer an agent.** Content in an agent session is untrusted. Isolation limits the effect to that session.
- **Chromium fixes arrive with Electron releases.** Between an Electron release and the Bonnie release that carries it, a known flaw can be present. The goal is 3 days.
