# ADR 0004 — DRM playback and passkeys

- Status: accepted
- Date: 2026-12-08

## Context

ADR 0001 chose stock Electron and noted that features tied to a vendor-signed Chromium build would be limited. Two of them matter for a daily-driver browser: playback of DRM-protected video and sign-in with passkeys.

This record is a desk evaluation. Nothing in it was tested in a Bonnie build. Statements about Electron and Chromium come from their public documentation and are marked "not verified" where Bonnie's own behaviour is concerned.

### DRM (Widevine)

- Protected streams on the large video and music services use Encrypted Media Extensions with the Widevine content decryption module (CDM).
- The Electron distribution does not include the Widevine CDM. The module is proprietary and is licensed by Google to browser vendors.
- Loading a CDM copied from another browser is not a workable route: the module is not redistributable, and services that require a verified media path reject a host application that is not signed for it.
- The known route is a third-party Electron distribution that bundles the CDM (castLabs maintains one), combined with a signing step for every release through that vendor's service, and a licence agreement for the CDM. That replaces the upstream Electron binaries with a third party's build and adds an external service to the release process.
- Even with the CDM, software-only decryption on Windows is normally limited to lower resolutions by the services themselves.

### Passkeys (WebAuthn)

- The bundled Chromium implements the WebAuthn API, so `navigator.credentials.create()` and `get()` exist in pages.
- Roaming authenticators (USB and NFC security keys speaking CTAP2 / U2F) are handled by Chromium's own code and are expected to work.
- Platform authenticators are different. On Windows, Chromium delegates to the system WebAuthn service, which owns the Windows Hello prompt and, on recent Windows versions, the security-key prompt too. Chrome also layers its own interface on top: an account chooser, the phone-as-authenticator (hybrid, QR code) flow and passkeys synced through a vendor account. Electron does not ship that interface layer, and how much of the system integration works in an Electron host is not documented with any guarantee.
- Bonnie has no passkey manager of its own: passkeys are not stored in the vault and are not synced.

## Decision

### DRM

- Version 1 ships on stock Electron, without a CDM. DRM-protected content does not play. This is a documented limitation, not a bug.
- Bonnie does not copy, download or side-load a CDM from another browser.
- Unprotected media (plain HTML5 video and audio, MSE streams without EME) is unaffected.

### Passkeys

- WebAuthn stays enabled as the bundled Chromium provides it. Bonnie neither adds to it nor disables it.
- Support is documented as **partial** until the checks below have been run on real hardware:

| Capability | Expected | Status in Bonnie |
|---|---|---|
| USB security key, registration and sign-in | works (Chromium built-in) | not verified |
| NFC security key | works where Windows exposes the reader | not verified |
| Windows Hello as platform authenticator (PIN, fingerprint, face) | limited | not verified |
| `isUserVerifyingPlatformAuthenticatorAvailable()` result | unknown | not verified |
| Passkey autofill in the sign-in field (conditional mediation) | not expected to work | not verified |
| Phone as authenticator through a QR code (hybrid transport) | not expected to work | not verified |
| Passkeys synced through a third-party account | not available | by design |
| Passkeys inside agent sessions (`chromium-proc`) | depends on the Chromium-family browser the driver launches; headless sessions cannot show a prompt | not verified |

- User-facing documentation says: security keys are expected to work; Windows Hello passkeys may not; when a site offers a fallback (password plus one-time code), use it.

## Consequences

- Subscription video and music services that require Widevine do not play in version 1. The limitation goes in the README and in the release notes.
- Sites that offer only a platform passkey, with no other sign-in method, may be unusable until Windows Hello support is verified or fixed.
- The table above is the test plan. Each row has to be run on Windows 10 and Windows 11 with a physical key and a Windows Hello device, and this record updated with the results. Until then no row may be advertised as supported.
- Read in the source, not run: Bonnie has no WebAuthn-specific code. The site permission handlers in `apps/desktop/src/main/services/permissions.ts` cover camera, microphone, location, notifications and similar permissions and contain nothing for WebAuthn. Whether a WebAuthn request reaches those handlers at all, and what happens if it does, is not verified.

### Future path

- DRM: evaluate the third-party Electron distribution with the CDM. Before adopting it, answer: who may sign releases and at what cost, how quickly that distribution follows Electron security releases, whether its licence terms are compatible with an Apache-2.0 project and with redistribution by forks, and whether auto-update keeps working with re-signed binaries. Adopting it supersedes part of ADR 0001 and needs its own record.
- Passkeys: run the verification table; if Windows Hello does not work through the system service, check whether Electron exposes hooks to supply the missing prompts. Storing passkeys in the Bonnie vault is a separate feature and out of scope here.
