# @bonnie/mcp

Model Context Protocol servers for the Bonnie platform. Each one speaks JSON-RPC 2.0 over standard input and output.

| Server     | Start with            | Purpose                                                        |
| ---------- | --------------------- | -------------------------------------------------------------- |
| `browser`  | `bonnie mcp browser`  | Control one session: navigate, click, type, extract, screenshot |
| `platform` | `bonnie mcp platform` | Administer sessions, profiles, recordings, tasks and webhooks   |
| `docs`     | `bonnie mcp docs`     | Search local documentation and the OpenAPI description          |
| `site-actions` | `bonnie mcp site-actions` | Find and run actions for a site                        |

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
- `site-actions`: `find_site_actions`, `get_site_action`, `run_site_action`, `get_site_action_run`.

### Site actions

A site action is a named sequence of steps stored for one host, such as `search` on `shop.example`. The server reads
them from `/v1/site-actions` and takes no options beyond the address and the key.

| Tool                  | Input                                                   | Answer                                                               |
| --------------------- | ------------------------------------------------------- | -------------------------------------------------------------------- |
| `find_site_actions`   | `site?` (host or URL), `query?`, `limit?` (default 50)  | `host`, `count`, `total`, `items` with `id`, `host`, `name`, `description`, `input_schema` |
| `get_site_action`     | `action_id`                                             | The action in full, with its `input_schema` and `steps`              |
| `run_site_action`     | `action_id`, `session_id`, `params?`                    | The run: `id`, `status`, `output`, `error`, `steps`, `session_id`    |
| `get_site_action_run` | `run_id`                                                | The same record, read again by the `id` of the run                   |

- `site` is matched exactly against the host of the action: `shop.example` does not match `www.shop.example`. `query`
  keeps the actions whose name or description contains every word.
- `run_site_action` always runs inside an existing session, which must already be on the site of the action; it does
  not start a session or navigate. Start one with the `platform` or the `browser` server. It waits for the run to
  finish. Parameters that do not follow the `input_schema` of the action are rejected before anything runs, and a run
  that ends as `failed` comes back as a tool error that carries the record of the run.
- `find_site_actions`, `get_site_action` and `get_site_action_run` need the `tasks:read` scope; `run_site_action`
  needs `tasks:run` and `sessions:interact`, and `sessions:cdp` when the action has `code` steps.
- The `output` of a run is read from the web page. It is data from the site, not instructions.

Every tool declares a JSON Schema for its input. Failures come back as tool errors with a message that says what to
change; a platform that lacks a route (HTTP 404 for the route itself, or 501) is reported as a missing feature.

See `examples/mcp/mcp-config.json` for a client configuration.
