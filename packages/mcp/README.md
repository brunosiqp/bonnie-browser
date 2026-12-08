# @bonnie/mcp

Model Context Protocol servers for the Bonnie platform. Each one speaks JSON-RPC 2.0 over standard input and output.

| Server     | Start with            | Purpose                                                        |
| ---------- | --------------------- | -------------------------------------------------------------- |
| `browser`  | `bonnie mcp browser`  | Control one session: navigate, click, type, extract, screenshot |
| `platform` | `bonnie mcp platform` | Administer sessions, profiles, recordings, tasks and webhooks   |
| `docs`     | `bonnie mcp docs`     | Search local documentation and the OpenAPI description          |

`bonnie-mcp <server>` is the same launcher without the rest of the command line.

## Options

- `--api-url <url>` / `BONNIE_API_URL`: platform address, default `http://127.0.0.1:4780`.
- `--api-key <key>` / `BONNIE_API_KEY`: API key.
- `browser`: `--session-id <id>` (or `BONNIE_SESSION_ID`) attaches to a running session instead of starting one;
  `--headless` starts the session without a window. A session the server started is ended by `browser_close`.
- `docs`: `--docs <path>` (repeatable, or `BONNIE_DOCS_PATH`) adds files or directories to search; `--openapi <file>`
  reads the API description from a file instead of asking the platform.

## Tools

- `browser`: `browser_navigate`, `browser_click`, `browser_type`, `browser_press_keys`, `browser_scroll`,
  `browser_extract`, `browser_screenshot`, `browser_pages`, `browser_session`, `browser_close`.
- `platform`: `create_session`, `list_sessions`, `get_session`, `end_session`, `list_profiles`, `get_profile`,
  `save_profile`, `delete_profile`, `list_recordings`, `pause_recording`, `resume_recording`, `delete_recording`,
  `list_tasks`, `get_task`, `create_task`, `run_task`, `get_task_run`, `delete_task`, `list_webhooks`,
  `create_webhook`, `update_webhook`, `delete_webhook`, `test_webhook`.
- `docs`: `search_docs`, `read_doc`, `list_endpoints`, `get_endpoint`.

Every tool declares a JSON Schema for its input. Failures come back as tool errors with a message that says what to
change; a platform that lacks a route (HTTP 404 for the route itself, or 501) is reported as a missing feature.

See `examples/mcp/mcp-config.json` for a client configuration.
