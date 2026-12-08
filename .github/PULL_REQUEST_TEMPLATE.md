## What changed

<!-- One or two sentences. Link the issue: "Closes #123". -->

## Why

## How it was tested

<!-- Commands you ran and what you checked by hand. Say so plainly if something could not be tested. -->

- [ ] `pnpm -r build`
- [ ] `pnpm -r typecheck`
- [ ] `pnpm -r test`
- [ ] End-to-end tests in `tests/e2e` (needed when the window, tabs, internal pages or the agent platform changed)

## Checklist

- [ ] The title follows Conventional Commits, e.g. `fix(platform): ...`
- [ ] New behaviour has a test; a bug fix has a test that fails without it
- [ ] Documentation is updated where the change makes it outdated
- [ ] Changes to the public surface (REST routes, session configuration, gateway endpoints, command-line flags) are described above, and breaking ones are marked with `!`
- [ ] A decision that is expensive to reverse has a record in `docs/adr/`
- [ ] New or updated production dependencies have an accepted licence and `THIRD_PARTY_NOTICES.md` is rebuilt
- [ ] New assets are my own work or freely licensed, and their origin is stated above
- [ ] No secrets, API keys or personal data in the code, tests, logs or screenshots

## Screenshots

<!-- For interface changes: before and after, light and dark theme. -->
