# Roadmap

This is the plan after 1.0.1. The versions say in which order the work is intended to happen. None of them has a date, and none is a promise. The order inside a version is not a priority order. What Bonnie lacks today is listed in [limitations.md](limitations.md).

To propose something, open a feature request on [GitHub](https://github.com/brunosiqp/bonnie-browser/issues).

## Version 1.1: a browser for every day

- **User profiles and Guest.** Profiles that are chosen and managed from the interface, and a Guest mode that keeps nothing.
- **Restored session.** Bring back the windows and tabs of the last session after a restart or a crash.
- **Passwords.** A more complete password manager. The passkey verification table of [ADR 0004](adr/0004-drm-and-passkeys.md) still has to be run on real hardware.
- **Defaults for daily use.** Review the settings a new installation starts with, so that Bonnie is comfortable without a visit to Settings.
- **Interface in pt-BR and en-US.** A translated interface in Brazilian Portuguese next to English.
- **A "more projects by the same developer" page** among the internal pages.

## Version 1.2: themes and built-in extensions

- **Themes.** More than light and dark with an accent colour.
- **Built-in Bonnie extensions**, each one optional:
  - an ad blocker;
  - refusal of cookie banners;
  - dark mode for sites that have none;
  - a CAPTCHA assistant that notices a challenge and pauses for a person. It never solves challenges.
- **DRM evaluation.** Evaluate the route described in [ADR 0004](adr/0004-drm-and-passkeys.md). It depends on licence and signing questions that have to be answered first, and the result may be that DRM playback stays out.

## Version 1.3: Linux and policies

- **Linux packages.** Build and test packages for Linux. The build configuration already names a target; the work is in testing the window, the default-browser registration and the vault key protection.
- **System policies.** Let an administrator fix settings for a machine.

## Later

- **Platform in its own process.** Move the agent platform out of the main process of the desktop app, so that a fault in it cannot affect the browser.
- **Server mode with PostgreSQL, Redis and S3.** A second store for deployments with more than one platform process, a shared queue for more than one worker, and S3-compatible storage for recordings, downloads, uploads, volumes and profiles. The interfaces for these already exist in the code; see [ADR 0005](adr/0005-server-mode-storage.md).
- **Experimental macOS build.**
- **Encrypted sync.** Keep bookmarks, history, passwords and open tabs in step between devices, encrypted on the device before anything leaves it.
- **Code signing, when available.** Sign the Windows installer and the application so that SmartScreen stops warning.

## Smaller items without a version

- Wider extension API coverage, updates for installed extensions, and a summary of the permissions an extension asks for before it is installed.
- An API to issue and revoke scoped keys without pairing.
- Masking for recordings and live views.
- The three routes that answer `501`.
- Published packages for the TypeScript and Python SDKs and the command line client.
- One environment variable name for the platform address across the SDKs, the command line client and the MCP servers.

## Done in 1.0.1

These were on this page for 1.0.0: an address strip for popup windows, signature verification of extension packages, a pipe instead of a debugging port for session browsers, scopes narrower than `sessions:control`, a test of the full update path, and Python tests in CI. See the [changelog](../CHANGELOG.md).
