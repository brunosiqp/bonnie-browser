# Server mode

Runs the agent platform without the desktop app: the HTTP API, the CDP gateway, live view, recordings, tasks and webhooks, with headless Chromium sessions inside one container.

```sh
cd deploy
cp .env.example .env
docker compose up -d --build
docker compose exec bonnie cat /data/api-key      # the key every request needs
curl -H "bonnie-api-key: <key>" http://127.0.0.1:4780/v1/sessions
```

`sh deploy/smoke.sh` checks a running container end to end.

## Settings

| Variable | Default | Meaning |
| --- | --- | --- |
| `BONNIE_PUBLISH_PORT` | `4780` | Port on the host, bound to `127.0.0.1` |
| `BONNIE_ALLOWED_HOSTS` | `bonnie` | Extra host names accepted in the `Host` header, comma separated |
| `BONNIE_ALLOWED_ORIGINS` | empty | Browser origins allowed to call the API, comma separated |
| `BONNIE_MEMORY_LIMIT` | `4g` | Memory limit of the container |

Inside the image, `bonnie serve` also reads `BONNIE_HOST`, `BONNIE_PORT`, `BONNIE_DATA_DIR`, `BONNIE_HEADLESS`, `BONNIE_CHROMIUM` and `BONNIE_CHROMIUM_ARGS`.

## Exposure

The compose file publishes the port on the loopback interface only. To reach the platform from other machines, put a reverse proxy that terminates TLS in front of it and list the proxy's host name in `BONNIE_ALLOWED_HOSTS`; requests addressed to any other name are refused. The API key grants full control of every session, so treat it like a password.

## Data

Everything lives in the `bonnie-data` volume: the SQLite database, recordings, profiles, files and the encrypted vault with its key. Back up the volume as a whole and keep it private.

## Limits of version 1

One container, one volume. No PostgreSQL, Redis or object storage, no horizontal scaling. See [ADR 0005](../docs/adr/0005-server-mode-storage.md).