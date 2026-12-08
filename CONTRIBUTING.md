# Contributing to Bonnie Browser

Bug reports, fixes and features are welcome. This page covers what you need to build the project, how to test a change and what a pull request should look like.

By taking part you agree to follow the [Code of Conduct](CODE_OF_CONDUCT.md). Security problems do not go in public issues; see [SECURITY.md](SECURITY.md).

## Requirements

- Node.js 26. The `engines` field accepts 24 or newer and CI currently runs on 24, but development happens on 26.
- pnpm 12. The exact version is pinned in the `packageManager` field of `package.json`; `corepack enable` picks it up.
- Windows 10 or 11 to run the desktop app and the end-to-end tests. The packages under `packages/` build and run their unit tests on Linux as well.
- Optional: `ffmpeg` on `PATH` (or `BONNIE_FFMPEG` pointing at it) to get MP4 session recordings. Without it recordings are stored as Motion JPEG.

## Repository layout

| Path | Content |
|---|---|
| `apps/desktop` | The Electron application: main process, preload scripts and the React interface. |
| `packages/platform` | Agent platform: REST API, session engine, CDP gateway, live view, recording. |
| `packages/browser-core` | History, bookmarks, downloads, passwords, site settings. |
| `packages/vault` | Encrypted vault, TOTP, secret placeholders, log redaction. |
| `tests/e2e` | End-to-end tests that drive the built app on a throwaway profile. |
| `tools/` | Build, capture and release scripts. |
| `docs/` | Architecture notes and decision records. |

[docs/architecture.md](docs/architecture.md) explains how the parts fit together.

## Build and run

```sh
pnpm install
pnpm --filter @bonnie/desktop build
```

The desktop app imports the workspace packages from their `dist` output. On a fresh clone build everything once with `pnpm -r build`; after that the filtered command above is enough when only the app changed.

Run the app in development mode with:

```sh
pnpm dev
```

Development builds keep their data in a separate `Bonnie Browser Dev` directory, so they do not touch the profile of an installed copy. Set `BONNIE_USER_DATA` to use another directory.

## Tests

Unit tests, for every workspace project:

```sh
pnpm -r test
```

Type checking:

```sh
pnpm -r typecheck
```

End-to-end tests live in `tests/e2e` and use the Node.js test runner. They start the built desktop app, so build first:

```sh
pnpm -r build
cd tests/e2e
node --test --test-concurrency=1 *.test.mjs
```

`pnpm --filter @bonnie/e2e e2e` runs the same command from the repository root.

A change is ready for review when the build, the type check and the unit tests pass. Run the end-to-end tests too when the change touches the window, tabs, internal pages or the agent platform. New behaviour needs a test; a bug fix needs a test that fails without the fix.

## Code style

- TypeScript in strict mode. Avoid `any`; narrow `unknown` instead.
- Formatting is handled by Prettier (`pnpm format`) with the settings in `.prettierrc.json`.
- Comments explain why, not what. Keep them short.
- No new runtime dependency without a reason stated in the pull request. Check its licence first (see below).

## Commits

Commit messages follow [Conventional Commits](https://www.conventionalcommits.org/):

```
<type>(<optional scope>): <summary in the imperative, lower case, no full stop>
```

Types in use: `feat`, `fix`, `docs`, `refactor`, `perf`, `test`, `build`, `ci`, `chore`. Scopes are the project names: `desktop`, `platform`, `browser-core`, `vault`, `e2e`, `tools`.

```
feat(platform): add tag filter to the session list
fix(desktop): keep the active tab when a pinned tab closes
docs: describe the recording file layout
```

A breaking change carries `!` after the type or scope and a `BREAKING CHANGE:` footer that says what to change on the caller's side.

Keep each commit to one logical change. CI runs `tools/release/verify-authorship.mjs`, which rejects attribution trailers in commit messages, third-party brand material and anything that looks like a secret in tracked files.

## Versioning

The project follows [Semantic Versioning](https://semver.org/). All workspace projects share one version number.

- The public surface is the REST API under `/v1`, the CDP gateway endpoints, the session configuration schema and the command-line flags.
- While the version is `0.x`, a minor release may contain breaking changes. They are always called out in the release notes.
- From `1.0.0` on, breaking changes to the public surface need a major release.

## Architecture decision records

Decisions that are expensive to reverse are recorded in `docs/adr/`. Write one when a change adds a dependency the project will lean on, changes the security model, changes the public surface, or rules an option out.

- File name: `NNNN-short-title.md`, using the next free number.
- Sections: status and date, `Context`, `Decision`, `Consequences`. Follow the existing records.
- State what was measured and what was not. Mark untested claims as "not verified".
- An accepted record is not rewritten. To change a decision, add a new record that supersedes it.

## Dependencies and licences

The project is Apache-2.0. Dependencies must have a compatible licence: MIT, ISC, BSD, Apache-2.0, MPL-2.0, 0BSD, BlueOak, CC0, Unlicense or Python-2.0 are fine. AGPL and SSPL are not accepted. Anything else needs a discussion in the pull request.

After adding, removing or updating a production dependency, rebuild the notices file and commit the result:

```sh
node tools/licenses/build-notices.mjs
```

The script rewrites `THIRD_PARTY_NOTICES.md` and exits with code 1 when it finds an AGPL or SSPL package.

## Assets

Only add images, icons, fonts and sounds that you made yourself or that are under a licence allowing redistribution under Apache-2.0. Say where each one comes from in the pull request. Do not add logos, typefaces, icon sets or interface artwork that belong to other companies or to other browsers.

## Pull requests

1. Open an issue first for anything larger than a small fix, so the approach can be agreed on before you write the code.
2. Branch from `main`. Keep the pull request focused on one topic.
3. Fill in the pull request template: what changed, why, and how you tested it.
4. Update the documentation that your change makes outdated.
5. Make sure CI is green.

Contributions are accepted under the Apache License 2.0, the licence of the project, as set out in section 5 of the [LICENSE](LICENSE).
