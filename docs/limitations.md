# Known limitations

This page lists what Bonnie Browser 1.0.0 does not do, does only in part, or has not been tested for. Ideas for closing these gaps are in [roadmap.md](roadmap.md).

## Installer and updates

- **The installer is not code-signed.** Windows SmartScreen warns before running it. Check the file against `SHA256SUMS.txt` from the release first. See [getting-started.md](getting-started.md#verify-the-download).
- **The install step of an update was not exercised.** The update check and the verified download of a newer version were tested against an update feed. Replacing an installed version with the downloaded one was not. Until that is confirmed, be ready to install a new version by hand.
- **The portable build does not update itself.** Download a new file to update.
- **Windows only.** Builds for macOS and Linux are not produced and the desktop app was not tested on those systems. The build configuration has entries for them, but nothing was built or run.

## Browser

- **DRM-protected video does not play.** The Widevine content decryption module is not part of the application, and Bonnie does not copy it from another browser. Subscription video and music services that require it do not work. Plain HTML5 video and audio are not affected. See [ADR 0004](adr/0004-drm-and-passkeys.md).
- **Passkey support is limited and unverified.** Bonnie has no passkey manager, and passkeys are not stored in its vault or synced. USB security keys are expected to work. Windows Hello passkeys may not. Passkey autofill in the sign-in field and using a phone through a QR code are not expected to work. None of this was tested on real hardware. When a site offers a password with a one-time code as a fallback, use it. See [ADR 0004](adr/0004-drm-and-passkeys.md).
- **Chrome extension support is partial.** Extensions run on the subset of the extension API that Electron provides, so an extension that relies on other browser APIs may not work or may work in part. Installing from the Chrome Web Store means pasting the store address or the extension ID on `bonnie://extensions`; Bonnie downloads the package, unpacks it and loads it. There is no in-store install button, no automatic update of installed extensions, and the signature of the downloaded package is not verified. "Load Unpacked…" loads an extension from a folder.
- **Popups opened as separate windows have no address bar.** A page that opens a real popup window gets a plain window without the toolbar, so the address of the popup is not visible. Links that open in a new tab are not affected.
- **No sync.** Bookmarks, history, passwords and open tabs stay on one device.
- **Password import is CSV only.** Bonnie never reads the password store of another browser. Direct import from Chrome and Edge covers bookmarks and history only, and other browsers are covered through a bookmarks HTML file.
- **The interface is in English only.**
- **Without an operating system encryption backend, the vault key is protected by file permissions only.** On Windows the backend is expected to be present. See [SECURITY.md](../SECURITY.md).

## Agent platform

- **`sessions:control` gives full control of the browser of a session.** A key with this scope can open a DevTools Protocol connection and do anything the browser can do in that session, including reading every page and cookie of it. There is no finer-grained permission inside a session.
- **The primary API key grants everything.** Over the API, narrower keys come only from agent access pairing.
- **CAPTCHAs are handed to a person and never solved automatically.** The session waits until a person completes the challenge in the live view. The `captcha_solver` switch of the session configuration is accepted and does nothing.
- **Three API routes answer `501`:** `GET /v1/agent-access/appendix/{appendixRef}`, `POST /v2/tasks/generate` and `GET /v2/tasks/{taskId}/generation-status`. See [api/compatibility.md](api/compatibility.md).
- **A matching route is not full field equivalence.** The compatibility matrix says that an endpoint exists. Some request fields are accepted and ignored, and some configuration switches have no effect on this platform. Only proxies of type `custom` are available.
- **The `chromium-proc` driver needs an installed browser.** It starts Google Chrome, Microsoft Edge or Chromium found on the machine, or the executable named by `BONNIE_CHROMIUM`. Bonnie does not download a browser for it.
- **The `electron-tab` driver has no headless mode and no extra browser contexts.** `Target.createTarget` and `Target.createBrowserContext` are not supported there. See [ADR 0002](adr/0002-session-drivers.md).
- **Recordings and live views are not masked by default.** They show whatever the session shows. Only text typed through a secret placeholder is concealed while it is typed.
- **MP4 recordings need `ffmpeg`.** Without it, recordings are Motion JPEG files with a JSON timing file.
- **No model is included.** The browsing agent works only after you add a model provider with your own key. The mock provider exists for tests and cannot be selected through the API.
- **Pages can steer an agent.** Content shown in an agent session is untrusted. Session isolation limits the damage to that session; it does not make the content trustworthy.
- **Schedules are evaluated in UTC**, and a task whose runs were missed while the platform was stopped runs once after the next start.
- **The platform runs in the main process of the desktop app.** A fault in the platform can affect the browser.

## Server mode

- **One container, one volume, SQLite.** There is no PostgreSQL, no Redis and no object storage. There is no high availability and no horizontal scaling, and running two containers on the same volume is not supported. See [ADR 0005](adr/0005-server-mode-storage.md).
- **Capacity is bounded by one machine.** The default is 10 concurrent sessions.
- **Chromium runs with `--no-sandbox` inside the container.** The container itself runs as an unprivileged user with every capability dropped.
- **The vault key sits next to the vault on the volume.** Protecting the volume is the job of the operator.
- **No built-in TLS.** The port is published on the loopback interface; reaching it from elsewhere needs a reverse proxy that terminates TLS.
- **The image is built and exercised in CI only**, by `deploy/smoke.sh`.

## Clients

- **The SDKs are not published to a package registry.** Use them from a clone of the repository.
- **The Python SDK is covered by unit tests only, and they are not part of CI.** The tests in `sdks/python/tests` run the client against a local fake server, not against a real platform.
- **The examples are untested.** The programs in `examples/` have no automated tests. The TypeScript examples are type-checked; the Python examples are not checked at all.
- **The SDKs and the command line client read different variables for the address:** `BONNIE_BASE_URL` for the SDKs, `BONNIE_API_URL` for the command line client and the MCP servers.

## Security review

No independent security audit or penetration test has been carried out. See [SECURITY.md](../SECURITY.md).

## Outside version 1

These are not part of version 1:

- code signing of the installer;
- macOS and Linux builds;
- DRM playback;
- a passkey manager;
- sync between devices;
- PostgreSQL, Redis or object storage backends for server mode;
- automatic solving of CAPTCHAs, which is out of scope for the project as a whole.
