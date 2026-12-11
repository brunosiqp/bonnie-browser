# Runbook: Chromium and Electron patches

Bonnie Browser gets its Chromium from Electron. A Chromium security fix reaches users only when a new Bonnie release ships a newer Electron. This runbook says how that release is made.

**Goal: a Bonnie release within 3 days of an Electron release that carries a security fix.**

## How an update is noticed

- The workflow `.github/workflows/electron-watch.yml` runs every day. It compares the Electron version in `pnpm-lock.yaml` with the published releases and opens an issue when the line in use has a newer patch, or when the line is no longer supported. The issue is labelled `security` when the patch brings a newer Chromium or its release notes mention a security fix.
- The same check runs by hand: `node tools/release/check-electron.mjs`. With `--strict` it exits with status 1 when an update is due.
- Dependabot is in alert mode for the other dependencies. It raises alerts and opens no pull requests.

## Support window

Electron supports its latest three major lines. Bonnie stays on a supported line, and moves to the next major before the line in use leaves the window. A major upgrade is planned work, not a patch: it goes through the full test suite and a normal release.

## Steps for a patch

Day 0 is the day the issue is opened.

1. **Day 0, triage.** Read the Electron release notes and the Chromium release notes for the versions in between. If a fix is reported as exploited in the wild, treat the release as urgent and aim for the same day.
2. **Day 0 or 1, update.** In `apps/desktop/package.json` set the new Electron version, run `pnpm install`, and commit the lockfile. Do not change anything else in the same commit.
3. **Test.** `pnpm -r build`, `pnpm -r typecheck`, `pnpm -r test`, `pnpm --filter @bonnie/e2e e2e`. Push and wait for CI, which also runs the update test against the installer.
4. **Day 1 or 2, release.** Set the patch version in every package, update `CHANGELOG.md` with a Security section that names the Electron and Chromium versions, build with `node tools/release/build-release.mjs`, check the feed with `node tools/release/check-update-feed.mjs`, tag, and publish the release as a normal release, not a pre-release. The update feed ignores pre-releases.
5. **Day 2 or 3, confirm.** Install the previous version, let it update, and confirm that it restarts on the new one. Close the issue with the release link.

## When the patch cannot ship in 3 days

Say so on the issue, with the reason and the new date. If the cause is a regression in Electron, check whether an older patch on the same line already has the security fix, or whether the next major line does.

## What is never done

- CI does not commit and does not publish releases.
- A security fix is not described in a public issue before the release that carries it. Use a private security advisory draft for anything that is specific to Bonnie.
