# Examples

Short programs that use a running Bonnie platform. Start one with the desktop app or with `bonnie serve`, then set:

```sh
export BONNIE_API_KEY=...                      # printed by `bonnie serve --show-key`
export BONNIE_API_URL=http://127.0.0.1:4780    # optional; this is the default
```

## TypeScript

Node 24 or newer runs the files directly.

```sh
pnpm install
cd examples/typescript
node session-playwright.ts https://example.com   # session + Playwright over CDP
node scheduled-task.ts <task-id> 30 name=value   # run a stored task every 30 minutes
node webhook-receiver.ts 8787                    # verify webhook signatures
node webhook-receiver.ts --self-test             # no platform needed
```

## Python

The client in `sdks/python` needs only the standard library. The session example also needs Playwright
(`pip install playwright`).

```sh
cd examples/python
export PYTHONPATH=../../sdks/python
python session_playwright.py https://example.com
python scheduled_task.py <task-id> 30 name=value
python webhook_receiver.py 8787
python webhook_receiver.py --self-test
```

## MCP

`mcp/mcp-config.json` registers the MCP servers with a client that reads the common `mcpServers` layout. There are
four servers: `browser`, `platform`, `docs` and `site-actions`.
Replace the API key placeholder, and point `--docs` at the documentation directory you want searched.

Stored tasks and webhooks depend on platform routes that may not be available in every build; the examples say so
when the platform answers that a route is missing.
