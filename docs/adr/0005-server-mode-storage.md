# ADR 0005 — Storage and services in server mode

- Status: accepted
- Date: 2026-12-08

## Context

The agent platform runs in two shapes. Inside the desktop app it serves one person on one computer. In server mode it runs without the app, in a container, for a team or a fleet of agents.

A common layout for such a server is a relational database server for metadata, an in-memory broker for queues and locks, and an object store for artifacts. That layout pays off when several platform processes share state. It also triples the number of moving parts someone has to run, back up and secure.

The platform today is a single process. Its metadata lives in SQLite (`node:sqlite`, WAL mode), its artifacts (recordings, downloads, uploads, volumes, profiles) are files under the data directory, its scheduler and webhook queue are in-process and persisted in the same database, and secrets sit in an encrypted vault file.

## Decision

Version 1 of server mode is one container with one volume:

- SQLite on the volume for metadata, scheduling and delivery queues.
- The file system of the volume for artifacts.
- No broker: the single process owns queues and locks.
- The container publishes its port on the loopback interface of the host. Reaching it from elsewhere goes through a reverse proxy that terminates TLS, and the proxy's host name has to be listed in `BONNIE_ALLOWED_HOSTS`.
- Sessions run headless Chromium inside the container. Chromium's own sandbox needs kernel features that containers usually withhold, so it runs with `--no-sandbox` while the container itself runs as an unprivileged user with every capability dropped and `no-new-privileges` set.

PostgreSQL, Redis and S3-compatible object storage are not part of version 1. The store, the artifact paths and the queues are behind interfaces (`Store`, `store.paths`, the webhook and task schedulers) so that each can gain a second implementation without changing the API.

## Consequences

- One command starts server mode and one volume is the whole backup.
- A single process bounds capacity: concurrent sessions are limited by the memory and CPU of one machine (`maxConcurrentSessions`, default 10).
- There is no high availability and no horizontal scaling in version 1. Running two containers on the same volume is not supported.
- The vault key of a server sits next to the vault on the volume. Protecting the volume is the operator's job until an external key provider (KMS, secret manager) is added.
- The image is built and exercised in CI only (`deploy/smoke.sh`); it was not run on a developer machine while writing this record.

## Follow-up

Tracked for after version 1: PostgreSQL store, S3-compatible artifact storage, a shared queue for more than one worker, and an external key provider for the vault.