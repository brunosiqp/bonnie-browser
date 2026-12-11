# Known limitations

This page lists what Bonnie Browser 1.0.1 does not do, does only in part, or has not been tested for. The plan for closing these gaps is in [roadmap.md](roadmap.md). The limits of the security model are in [security.md](security.md#known-limits).

## Installer and updates

- **The installer is not code-signed.** Windows SmartScreen warns before running it. Check the file against `SHA256SUMS.txt` from the release first. See [getting-started.md](getting-started.md#verify-the-download).
- **The update path is tested in CI, not on many machines.** A test on a Windows runner installs the previous release, lets it download and verify the new build, and checks that the next start runs the new version. Machines with other security software or policies were not tried.
- **The portable build does not update itself.** It looks for a newer version, says so and opens the download page. Download the new file to update.
- **Windows only.** Builds for macOS and Linux are not produced and the desktop app was not tested on those systems. The build configuration has entries for them, but nothing was built or run.

## Browser

- **DRM-protected video does not play.** The Widevine content decryption module is not part of the application, and Bonnie does not copy it from another browser. Subscription video and music services that require it do not work. Plain HTML5 video and audio are not affected. See [ADR 0004](adr/0004-drm-and-passkeys.md).
- **Passkey support is limited and unverified.** Bonnie has no passkey manager, and passkeys are not stored in its vault or synced. USB security keys are expected to work. Windows Hello passkeys may not. Passkey autofill in the sign-in field and using a phone through a QR code are not expected to work. None of this was tested on real hardware. When a site offers a password with a one-time code as a fallback, use it. See [ADR 0004](adr/0004-drm-and-passkeys.md).
- **Chrome extension support is partial.** Extensions run on the subset of the extension API that Electron provides, so an extension that relies on other browser APIs may not work or may work in part. Installing from the Chrome Web Store means pasting the store address or the extension ID on `bonnie://extensions`; Bonnie downloads the package, verifies its signature, unpacks it and loads it. There is no in-store install button, no automatic update of installed extensions and no summary of the permissions an extension asks for before it is installed. "Load Unpacked…" loads an extension from a folder, without a signature check.
- **Extensions installed by 1.0.0 are installed again.** A copy from 1.0.0 is not loaded until a verified copy has replaced it, which needs a connection to the store. An extension that is no longer in the store stays off.
- **Popup windows have an address strip, not a toolbar.** A popup shows where its content comes from and whether the connection is secure. It has no navigation buttons, no editable address field and no tabs. One page may have 5 popups open at a time, and may open 10 tabs or popups in 10 seconds; further requests are blocked.
- **The origin mark on downloads is a Windows feature.** It is written on file systems that support it (NTFS). On a drive that cannot hold it, the download is shown with a warning and Windows will not warn before the file is opened.
- **No sync.** Bookmarks, history, passwords and open tabs stay on one device.
- **Password import is CSV only.** Bonnie never reads the password store of another browser. Direct import from Chrome and Edge covers bookmarks and history only, and other browsers are covered through a bookmarks HTML file.
- **The interface is in English only.**
- **Without an operating system encryption backend, the vault key is protected by file permissions only.** On Windows the backend is expected to be present. When it is missing, the Passwords page says so. See [SECURITY.md](../SECURITY.md).

## Agent platform

- **`sessions:cdp` gives full control of the browser of a session.** A key with this scope, or a `cdp` session token, can open a DevTools Protocol connection and do anything the browser can do in that session, including reading every page and cookie of it. `sessions:view` and `sessions:interact` are narrower, but there is no finer-grained permission inside a DevTools Protocol connection.
- **The primary API key grants everything.** Over the API, narrower keys come only from agent access pairing.
- **The API key is not accepted in a URL.** Client code that connected to the gateway with `?apiKey=` has to use the `cdp_url` of the session, or send the key in a header.
- **Downloads and uploads go through the platform, not through the DevTools Protocol client.** A download is saved in the directory of the session, whatever path the client asked for, so Playwright `download.path()` and `saveAs()` do not apply; fetch the files with `GET /v1/sessions/{id}/downloads`. A file input takes only files that were uploaded to the session, by the session-relative `file_path` that the upload returns.
- **Some DevTools Protocol methods are refused.** Navigation to local files and to pages of the browser itself, and a few domains that act on the host (`PWA`, `Tethering`, `Cast`, `SystemInfo`), answer with a protocol error. The `electron-tab` driver accepts a fixed list of page domains only. See [agent-platform.md](agent-platform.md#what-the-gateway-restricts).
- **The live view can be framed only by allowed origins.** Embedding it in a page on another origin needs that origin in `BONNIE_ALLOWED_ORIGINS`.
- **Local callers share the limit on routes without a key.** These routes are limited by remote address, and every program on the computer has the same loopback address.
- **CAPTCHAs are handed to a person and never solved automatically.** The session waits until a person completes the challenge in the live view. The `captcha_solver` switch of the session configuration is accepted and does nothing.
- **Three API routes answer `501`:** `GET /v1/agent-access/appendix/{appendixRef}`, `POST /v2/tasks/generate` and `GET /v2/tasks/{taskId}/generation-status`. The reasons are in [api/compatibility.md](api/compatibility.md).
- **The platform behaves differently from the reference API in places.** Of 140 reference routes, 137 are implemented and 73 are validated by schema with the reference client libraries; see [the three levels](api.md#the-three-levels-of-the-matrix). The validation run found differences on 33 implemented routes, 10 had no successful call and 21 were not called. The differences that were found are of these kinds:
  - several answers are wrapped in `data` where the reference returns the fields at the top level (applications, auth flows, identities, extensions);
  - some creation routes answer `200` where the reference answers `201`;
  - some fields that the reference declares as required are absent or `null` (batch sessions, billing, the task list, agent access);
  - some bodies have another media type: session downloads come as a ZIP archive, a recording without `ffmpeg` is Motion JPEG, and the screenshot tool returns JPEG;
  - uploads answer with one session-relative `file_path` and not with a list of paths.

  The full list is at the end of [api/compatibility.md](api/compatibility.md). Some request fields are accepted and ignored, and some configuration switches have no effect on this platform. Only proxies of type `custom` are available.
- **Authorization is stricter than a single key.** Scoped keys get `403` on routes outside their scopes, and a session configuration needs the scope of every stored resource it uses. A client written for one all-powerful key works unchanged only with the primary key.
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
- **The Python SDK is tested on Linux only.** Its tests run in CI against a local fake server and against a running platform, on a Linux runner. They do not run on Windows in CI.
- **The TypeScript examples are type-checked, not run.** The Python examples run in CI. The TypeScript programs in `examples/` have no automated run.
- **The `actions` resource of the SDKs changed in 1.0.1.** It uses `/v1/site-actions`: an action is addressed by its id and runs inside an existing session. Code written against the 1.0.0 methods has to be adapted.
- **The SDKs and the command line client read different variables for the address:** `BONNIE_BASE_URL` for the SDKs, `BONNIE_API_URL` for the command line client and the MCP servers.

## Security review

No independent security audit or penetration test has been carried out. Version 1.0.1 follows a review by the project itself; what it covers is in [security.md](security.md). See also [SECURITY.md](../SECURITY.md).

## Performance

Bonnie starts more slowly than Microsoft Edge and Google Chrome on the same machine and uses more memory with 30 tabs open. The numbers and the method are in [performance.md](performance.md).

## Outside version 1

These are not part of version 1:

- code signing of the installer;
- macOS and Linux builds;
- DRM playback;
- a passkey manager;
- sync between devices;
- PostgreSQL, Redis or object storage backends for server mode;
- automatic solving of CAPTCHAs, which is out of scope for the project as a whole.
