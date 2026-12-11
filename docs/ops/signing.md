# Runbook: code signing

Bonnie Browser is published unsigned. The pipeline for signing it through the SignPath Foundation is in the repository and switched off. This runbook says what the pipeline does, what the owner has to provide to switch it on, and what stays unsigned even then.

**State: off.** Nothing here has run against a SignPath account. The section "Not verified yet" lists what that leaves open.

## The pieces

| Piece | What it does |
|---|---|
| `.github/workflows/release-build.yml` | Builds the Windows artifacts on a GitHub-hosted runner, signs them when signing is on, and uploads them as a workflow artifact. It never creates a release and never commits. |
| `tools/release/finalize-signed.mjs` | After signing, regenerates `latest.yml`, the installer's `.blockmap` and `SHA256SUMS.txt`, then verifies the directory by reading every file again. |
| `tools/release/build-release.mjs` | Unchanged in behaviour. Writes the SBOM and `SHA256SUMS.txt`. |

The workflow runs on a `v*` tag and by hand (`gh workflow run release-build.yml`). On a tag it fails early when the tag is not `v` followed by the version in `apps/desktop/package.json`.

It has three modes. The mode is in the job summary and in the name of the uploaded artifact (`bonnie-windows-unsigned`, `bonnie-windows-signed`, `bonnie-windows-rehearsal`).

- **unsigned** (the default). One `electron-builder --win` run, as in `ci.yml`, then the SBOM and the checksums.
- **signed.** Used when the repository variable `SIGNING_ENABLED` is `true` and every setting below exists. If the variable is `true` and a setting is missing, the build goes on unsigned with a warning; it does not fail and it does not pretend.
- **rehearsal.** Manual runs only (`-f rehearsal=true`). The same steps as the signed mode, with a self-signed certificate created on the runner and deleted at the end of the job. It needs no account. The result is for testing and is never published.

## Why the metadata is regenerated

A signature is appended to the executable, so the signed installer has other bytes and another size than the one electron-builder described. Three files are derived from those bytes:

- `latest.yml` holds the SHA-512 and the size of the installer. The updater refuses a download that does not match.
- `Bonnie-Setup-<version>-x64.exe.blockmap` lists the blocks of the installer for differential downloads. A block map of the unsigned file describes blocks the signed file does not have, which breaks the differential download.
- `SHA256SUMS.txt` covers the installer, the portable build, the block map and `latest.yml`.

`finalize-signed.mjs` rewrites only the digests in `latest.yml` (`files[].sha512`, `files[].size`, and the top-level `path` and `sha512`). The version, the release date and every other key stay as they were. The block map is written by the same function electron-builder uses (`app-builder-lib`, `targets/blockmap`; version 26 no longer ships a separate `app-builder` binary for this), and then checked independently: gzip around JSON, version `"2"`, one entry named `file`, and every block hashed again from the file. On an unsigned build the script changes nothing, byte for byte. Running it twice changes nothing.

`node tools/release/finalize-signed.mjs --release-dir <directory> --check` verifies a directory without writing. Use it on the downloaded artifact before publishing.

## The signed flow, step by step

1. `electron-builder --win --dir` builds `release/win-unpacked`. The fuses and the version resources of `Bonnie.exe` are set here.
2. `Bonnie.exe` is stored as the workflow artifact `unsigned-app` and submitted to SignPath. The signed file replaces the one in `release/win-unpacked`.
3. `electron-builder --win --prepackaged release/win-unpacked` builds the installer and the portable build from that directory. In this mode electron-builder does not repack or edit the application, so the signed executable goes into both as it is.
4. The installer and the portable build are stored as the workflow artifact `unsigned-installers` and submitted to SignPath. The signed files replace the ones in `release/`.
5. `build-release.mjs --skip-build` writes the SBOM, `finalize-signed.mjs` regenerates the metadata, and `finalize-signed.mjs --check` verifies it.
6. The update test (`tools/release/update-e2e.mjs`) installs the previous release and updates it to this build.
7. The artifacts are uploaded as one workflow artifact.

There are two signing requests per build. With a SignPath Foundation certificate each release needs a manual approval, so expect to approve both in the SignPath web interface while the job waits. The action waits up to one hour for each; the job stops after four hours.

## What the owner provides

Create these in the repository settings, under Secrets and variables, Actions.

| Kind | Name | Value |
|---|---|---|
| Secret | `SIGNPATH_API_TOKEN` | API token of a SignPath user with submitter permission on the signing policy |
| Variable | `SIGNPATH_ORGANIZATION_ID` | SignPath organization id |
| Variable | `SIGNPATH_PROJECT_SLUG` | Slug of the SignPath project |
| Variable | `SIGNPATH_SIGNING_POLICY_SLUG` | Slug of the signing policy, for example `release-signing` |
| Variable | `SIGNPATH_ARTIFACT_CONFIGURATION_APP` | Slug of the artifact configuration for the application executable |
| Variable | `SIGNPATH_ARTIFACT_CONFIGURATION_INSTALLERS` | Slug of the artifact configuration for the installer and the portable build |
| Variable | `SIGNING_ENABLED` | `true` to switch signing on; anything else, or absent, is off |

In SignPath:

- Add the predefined trusted build system "GitHub.com" to the organization and link it to the project. The project's repository is `github.com/brunosiqp/bonnie-browser`.
- Create two artifact configurations. The upload step stores each artifact as a ZIP archive, so the root element is `<zip-file>`. Both declare a `version` parameter, which the workflow sends, and restrict the product name and version, which the SignPath Foundation requires for every signed binary.

Application executable (`Bonnie.exe` reports product version `<version>.0`):

```xml
<artifact-configuration xmlns="http://signpath.io/artifact-configuration/v1">
  <parameters>
    <parameter name="version" required="true" />
  </parameters>
  <zip-file>
    <pe-file path="Bonnie.exe" product-name="Bonnie" product-version="${version}.0">
      <authenticode-sign />
    </pe-file>
  </zip-file>
</artifact-configuration>
```

Installer and portable build (both report product version `<version>`):

```xml
<artifact-configuration xmlns="http://signpath.io/artifact-configuration/v1">
  <parameters>
    <parameter name="version" required="true" />
  </parameters>
  <zip-file>
    <pe-file path="Bonnie-Setup-${version}-x64.exe" product-name="Bonnie" product-version="${version}">
      <authenticode-sign />
    </pe-file>
    <pe-file path="Bonnie-Portable-${version}-x64.exe" product-name="Bonnie" product-version="${version}">
      <authenticode-sign />
    </pe-file>
  </zip-file>
</artifact-configuration>
```

These two are written from SignPath's public documentation and from the version resources of the 1.0.1 build. They have not been loaded into SignPath. Uploading a sample of each artifact in the SignPath interface generates a configuration to compare against.

### Workflow permissions

The workflow has `contents: read` and `actions: read`.

- `contents: read`: checkout, and downloading the previous release for the update test.
- `actions: read`: the SignPath action uses the workflow token to read the details of the run and to download the unsigned artifact. SignPath's documentation names `actions: read` and `contents: read` as the permissions that token needs.

It has no write permission of any kind. The release is created by the owner.

The action is pinned to the commit of its tag `v3.2`. Review the change before moving the pin.

## Switching it on

Do these in order. Do not skip the rehearsal and the test-signing run.

1. **Rehearsal.** `gh workflow run release-build.yml -f rehearsal=true`. This is the first time the two-run build (`--dir`, then `--prepackaged`) and `finalize-signed.mjs` meet real artifacts on a runner. The update test must pass.
2. Enter the settings above. Point `SIGNPATH_SIGNING_POLICY_SLUG` at the project's test-signing policy and set `SIGNING_ENABLED` to `true`.
3. Run the workflow by hand. With a test certificate the job warns that the signatures are not trusted and goes on. The update test must pass. Do not publish this build.
4. Point `SIGNPATH_SIGNING_POLICY_SLUG` at the release-signing policy. Run again and approve the two requests. The job must report the signatures as `Valid` and the update test must pass.
5. From then on, a `v*` tag produces a signed build.

**The update test must pass on signed-shaped artifacts before the first signed release.** `finalize-signed.mjs` is code on the update path: if it writes a wrong digest, every installed copy refuses the update. The rehearsal and the test-signing run exist to find that before users do.

To switch signing off again, delete `SIGNING_ENABLED` or set it to anything but `true`.

## Publishing a build

The workflow stops at the workflow artifact. The owner publishes:

```powershell
gh run download <run id> --name bonnie-windows-signed --dir signed
node tools/release/finalize-signed.mjs --release-dir signed --check
Get-AuthenticodeSignature signed\*.exe | Format-List Path, Status, SignerCertificate
gh release create v<version> (Get-ChildItem signed -File).FullName --title "Bonnie Browser <version>" --notes-file <notes>
```

The release is a normal release, not a pre-release, as in `docs/ops/chromium-patches.md`.

## What is signed and what is not

Signed, when signing is on:

- `Bonnie.exe`, the application executable, inside the installer and inside the portable build.
- `Bonnie-Setup-<version>-x64.exe`, the installer.
- `Bonnie-Portable-<version>-x64.exe`, the portable build.

Not signed:

- **The uninstaller.** electron-builder builds `Uninstall Bonnie.exe` first, hands it to its own signer, and embeds it in the installer. In this flow electron-builder has no certificate, so the uninstaller goes in unsigned, and signing the installer afterwards signs only the outer file. SignPath's artifact configuration reference has no element that opens an NSIS installer, so it cannot be reached there either. An installed copy of Bonnie therefore has an unsigned uninstaller. Signing it would need a signing request in the middle of electron-builder's installer build, which the build does not offer as a separate step.
- **`resources\elevate.exe`** and the libraries that come with Electron (`ffmpeg.dll`, `dxcompiler.dll`, `vk_swiftshader.dll`, `vulkan-1.dll`, `electron_wer.dll`). They are other projects' binaries. The SignPath Foundation allows unsigned upstream binaries inside a signed package and does not allow signing them with this project's certificate.
- **The block map, `latest.yml`, the SBOM and `SHA256SUMS.txt`.** They are data files. Their integrity rests on the GitHub release, as before.

What signing does not change:

- **The updater does not check the publisher.** electron-updater compares the signer of a downloaded installer with a `publisherName` stored in the installed application, and electron-builder stores that name only when it signs the application itself. Here it does not, so updates are checked by SHA-512 against `latest.yml` only, exactly as today. Turning the publisher check on means setting `win.signtoolOptions.publisherName` in `apps/desktop/electron-builder.yml` to the subject name of the certificate, starting with a release that is itself signed. That is a separate change with its own update test: from then on an installed copy refuses any installer that is unsigned or signed by another name.
- **SmartScreen reputation** is earned per certificate over time. A signed first release can still show a warning.

## SignPath Foundation conditions that matter here

From the Foundation's published conditions (signpath.org/terms), which are marked as a draft there:

- **Open source, built verifiably.** OSI-approved licence, no proprietary components, and the binaries are built from the public repository by an automated build. For open-source projects SignPath checks that every job of the run was on a GitHub-hosted runner and that the artifact was stored as a workflow artifact before it was submitted. The workflow has one job on `windows-latest`; keep it that way, and never move a step to a self-hosted runner.
- **Own binaries only.** Only artifacts built from this project's source may be signed. See the open question about `Bonnie.exe` below.
- **No features meant to get around protections.** The conditions exclude software with features designed to find or exploit vulnerabilities or to circumvent security measures. This is why Bonnie does not solve CAPTCHAs and does not disguise automation. A feature of that kind would put the certificate at risk for every release, not only the one that carries it.
- **Privacy and system changes.** No data leaves for systems the user did not specify without a privacy policy shown at installation and a way to turn it off. No change to the system configuration without a warning. An uninstaller is provided.
- **Every release is approved by hand** in SignPath by a team member.
- **Multi-factor authentication** on the SignPath account and on the GitHub account.
- **A "Code signing policy" on the project's home page**, with the sentence "Free code signing provided by SignPath.io, certificate by SignPath Foundation", the roles (authors, reviewers, approvers) and the privacy statement. The README and the release notes need this before the first signed release.
- **Metadata.** Every signed binary has its product name and product version set, and the artifact configuration enforces them. The examples above do.
- **Released and documented.** The project must already be released in the form to be signed and describe what it does on its download page.

The publisher shown by Windows will be "SignPath Foundation", not the project or the owner. The Foundation can pause the subscription or revoke the certificate if the conditions are broken.

## Not verified yet

Nothing below could be checked without a SignPath account or a run on a GitHub runner.

- No signing request has been submitted. The inputs of the action were read from its `action.yml` and from docs.signpath.io on 2026-12-11; that the organization, project, policy and artifact configurations accept these artifacts is untested.
- Whether the Foundation accepts `Bonnie.exe` for signing. It is Electron's prebuilt executable with Bonnie's name, icon, version resources and fuses, not a binary compiled from this repository. The conditions say to sign only binaries built from the project's own source. Ask SignPath before relying on it. If the answer is no, the first signing request is dropped and only the installer and the portable build are signed.
- Whether SignPath accepts a 250 MB executable in one request, and how long it takes.
- The layout of the files SignPath returns. The workflow expects the signed files under the same names at the top of the output directory and fails with a clear message otherwise.
- What SignPath does with a `version` parameter that an artifact configuration does not declare. Both example configurations declare it.
- The two-run build (`--dir`, then `--prepackaged`) has not been run for this project. It was read from the source of electron-builder 26.18: with `--prepackaged` the packaging step is skipped and the directory is used as it is. The rehearsal is the first real run.
- The rehearsal's self-signing steps (`New-SelfSignedCertificate`, `Set-AuthenticodeSignature`) have not been run on a runner.
- `finalize-signed.mjs` was tested with fake files (`node --test tools/release/finalize-signed.test.mjs`) and against a copy of the real 1.0.1 artifacts: unchanged files came back byte for byte, including the block map, and after bytes were appended to the installer the regenerated files verified. It has not yet been through the update test with a signed installer.
