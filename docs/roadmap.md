# Roadmap

These are ideas for version 1.1 and later. None of them has a date, and none is a promise. The order inside each group is not a priority order. What version 1 lacks today is listed in [limitations.md](limitations.md).

To propose something, open a feature request on [GitHub](https://github.com/brunosiqp/bonnie-browser/issues).

## Distribution

- **Code signing.** Sign the Windows installer and the application so that SmartScreen stops warning, and verify the full update path, including the install step, on signed builds.
- **macOS and Linux builds.** Produce and test packages for both systems. The build configuration already names the targets; the work is in testing the window, the default-browser registration and the vault key protection on each system.

## Browser

- **Passkeys.** Run the verification table of [ADR 0004](adr/0004-drm-and-passkeys.md) on real hardware, fix what does not work with Windows Hello, and then consider storing passkeys in the Bonnie vault.
- **Sync.** Keep bookmarks, history, passwords and open tabs in step between devices, with encryption on the device before anything leaves it.
- **DRM playback.** Evaluate the route described in [ADR 0004](adr/0004-drm-and-passkeys.md). It depends on licence and signing questions that have to be answered first.
- **Extensions.** Wider API coverage, signature verification of downloaded packages and updates for installed extensions.
- **An address bar for popup windows.**
- **A translated interface**, starting with Brazilian Portuguese.

## Agent platform

- **Remote-debugging pipe for headless sessions.** Talk to the session browser over a pipe instead of a local debugging port, so that no port is opened at all.
- **Platform in a utility process.** Move the platform out of the main process of the desktop app, so that a fault in it cannot affect the browser.
- **Finer permissions inside a session.** Scopes narrower than `sessions:control`, and an API to issue and revoke scoped keys.
- **The three routes that answer `501`.**
- **Masking for recordings and live views.**

## Server mode

- **PostgreSQL store.** A second implementation of the store for deployments with more than one platform process.
- **S3-compatible artifact storage** for recordings, downloads, uploads, volumes and profiles.
- **A shared queue** for more than one worker, and with it horizontal scaling.
- **An external key provider** for the vault, such as a KMS or a secret manager.

The interfaces for these already exist in the code (`Store`, the artifact paths, the webhook and task schedulers). See [ADR 0005](adr/0005-server-mode-storage.md).

## Clients

- **Published packages** for the TypeScript and Python SDKs and the command line client.
- **Python tests in CI**, and end-to-end tests for the Python SDK and the examples.
- **One environment variable name** for the platform address across the SDKs, the command line client and the MCP servers.
