# ADR 0001 — Electron, TypeScript and a pnpm monorepo

- Status: accepted
- Date: 2026-12-07

## Context

Bonnie must be a complete daily-driver browser and an automation platform. Maintaining a Chromium fork is out of reach for a small project: the build alone takes hours and every upstream release needs a rebase.

## Decision

- The desktop app is built on Electron (bundled Chromium, native DevTools Protocol access) with a React user interface.
- Everything is TypeScript in strict mode, organised as a pnpm workspace: `apps/*` for the desktop shell, `packages/*` for the platform core, SDKs and CLI.
- Local persistence uses the SQLite engine built into Node (`node:sqlite`), so no native module has to be compiled.

## Consequences

- Chromium security updates arrive through Electron releases and must be tracked.
- Features that need a Google-signed build (Widevine, some Web Store flows) are limited; see the dedicated ADRs.