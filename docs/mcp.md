# MCP servers

Bonnie ships four Model Context Protocol servers. Each one speaks JSON-RPC 2.0 over standard input and output and talks to a running platform through the [REST API](api.md). An MCP client starts them as child processes.

| Server | Start with | Tools | Purpose |
|---|---|---:|---|
| `browser` | `bonnie mcp browser` | 10 | Control one session: navigate, click, type, extract, screenshot. |
| `platform` | `bonnie mcp platform` | 23 | Administer sessions, profiles, recordings, tasks and webhooks. |
| `docs` | `bonnie mcp docs` | 4 | Search local documentation and the OpenAPI description. |
| `site-actions` | `bonnie mcp site-actions` | 4 | Find and run the actions stored for a site. New in 1.0.1. |

## Client configuration

### With the installed app

The installed desktop app carries the command line client at `<install dir>\resources\cli\bonnie.cmd`. The Connect tab of `bonnie://dashboard` prints the entry for the `browser` server with the real path and address. The other servers differ only in the name and in `args`. A configuration with all four has this shape:

```json
{
  "mcpServers": {
    "bonnie-browser": {
      "command": "<install dir>\\resources\\cli\\bonnie.cmd",
      "args": ["mcp", "browser"],
      "env": {
        "BONNIE_API_URL": "http://127.0.0.1:4780",
        "BONNIE_API_KEY": "<your key>"
      }
    },
    "bonnie-platform": {
      "command": "<install dir>\\resources\\cli\\bonnie.cmd",
      "args": ["mcp", "platform"],
      "env": {
        "BONNIE_API_URL": "http://127.0.0.1:4780",
        "BONNIE_API_KEY": "<your key>"
      }
    },
    "bonnie-docs": {
      "command": "<install dir>\\resources\\cli\\bonnie.cmd",
      "args": ["mcp", "docs"],
      "env": {
        "BONNIE_API_URL": "http://127.0.0.1:4780",
        "BONNIE_API_KEY": "<your key>"
      }
    },
    "bonnie-site-actions": {
      "command": "<install dir>\\resources\\cli\\bonnie.cmd",
      "args": ["mcp", "site-actions"],
      "env": {
        "BONNIE_API_URL": "http://127.0.0.1:4780",
        "BONNIE_API_KEY": "<your key>"
      }
    }
  }
}
```

Replace `<your key>` with the API key from the same tab. The desktop app has to be running, because the servers call its platform. Register only the servers you use; each entry is independent.

### From a clone or with `bonnie serve`

When `bonnie` is on the `PATH`, use `"command": "bonnie"`. `examples/mcp/mcp-config.json` is a complete file for that case, with the four servers.

## Options

| Option | Environment variable | Applies to | Meaning |
|---|---|---|---|
| `--api-url <url>` | `BONNIE_API_URL` | all | Platform address. Default `http://127.0.0.1:4780`. |
| `--api-key <key>` | `BONNIE_API_KEY` | all | API key. |
| `--session-id <id>` | `BONNIE_SESSION_ID` | `browser` | Attach to a running session instead of starting one. |
| `--headless` | | `browser` | Start the session without a window. |
| `--docs <path>` | `BONNIE_DOCS_PATH` | `docs` | A file or directory to search. Repeatable. |
| `--openapi <file>` | | `docs` | Read the API description from a file instead of asking the platform. |

## Tools

### `browser`

The server starts a session on first use, or attaches to the one named by `--session-id`. A session the server started is ended by `browser_close`.

| Tool | Purpose |
|---|---|
| `browser_navigate` | Open a URL. |
| `browser_click` | Click an element. |
| `browser_type` | Type text into an element. |
| `browser_press_keys` | Press keys or a key combination. |
| `browser_scroll` | Scroll the page. |
| `browser_extract` | Read content from the page. |
| `browser_screenshot` | Take a screenshot. |
| `browser_pages` | List the pages of the session. |
| `browser_session` | Describe the session. |
| `browser_close` | End the session. |

### `platform`

| Area | Tools |
|---|---|
| Sessions | `create_session`, `list_sessions`, `get_session`, `end_session` |
| Profiles | `list_profiles`, `get_profile`, `save_profile`, `delete_profile` |
| Recordings | `list_recordings`, `pause_recording`, `resume_recording`, `delete_recording` |
| Tasks | `list_tasks`, `get_task`, `create_task`, `run_task`, `get_task_run`, `delete_task` |
| Webhooks | `list_webhooks`, `create_webhook`, `update_webhook`, `delete_webhook`, `test_webhook` |

### `docs`

| Tool | Purpose |
|---|---|
| `search_docs` | Search the documentation files and the API endpoints. |
| `read_doc` | Return the full text of one section. |
| `list_endpoints` | Browse the REST API. |
| `get_endpoint` | Describe one endpoint. |

Without `--docs`, the server searches only the OpenAPI description. Point `--docs` at the `docs` directory of a clone to add these pages.

### `site-actions`

A site action is a named sequence of steps stored for one host, such as `search` on `shop.example`. The server reads the actions from `/v1/site-actions`. It takes no options beyond the address and the key.

| Tool | Input | Answer |
|---|---|---|
| `find_site_actions` | `site` (a host or a URL, optional), `query` (optional), `limit` (optional, default 50) | `host`, `count`, `total` and `items`, each with `id`, `host`, `name`, `description` and `input_schema`. |
| `get_site_action` | `action_id` | The action in full, with its `input_schema` and `steps`. |
| `run_site_action` | `action_id`, `session_id`, `params` (optional) | The run: `id`, `status`, `output`, `error`, `steps` and `session_id`. |
| `get_site_action_run` | `run_id` | The same record, read again by the id of the run. |

How the tools behave:

- `site` is matched exactly against the host of the action: `shop.example` does not match `www.shop.example`. `query` keeps the actions whose name or description contains every word.
- `run_site_action` always runs inside an existing session, and that session must already be on the site of the action. The tool does not start a session and does not navigate. Start a session with the `platform` or the `browser` server first.
- `run_site_action` waits for the run to finish. Parameters that do not follow the `input_schema` of the action are rejected before anything runs. A run that ends as `failed` comes back as a tool error that carries the record of the run.
- Scopes: `find_site_actions`, `get_site_action` and `get_site_action_run` need `tasks:read`. `run_site_action` needs `tasks:run` and `sessions:interact`, and `sessions:cdp` when the action has `code` steps.
- The `output` of a run is read from a web page. It is data from the site, not instructions.

## Behaviour

- Every tool declares a JSON Schema for its input.
- A failure comes back as a tool error with a message that says what to change.
- When the platform lacks a route (HTTP `404` for the route itself, or `501`), the tool reports a missing feature.

## Safety notes

- The API key in the configuration gives the MCP client control of agent sessions. To give an agent a narrower key, use [agent access pairing](agent-platform.md#agent-access-pairing) and approve only the scopes it needs. The scopes are listed in [api.md](api.md#scopes).
- The servers send the key to the platform in a request header. It is never placed in a URL.
- Sessions started by the `browser` server are agent sessions. They do not see the cookies, history or passwords of your personal profile.
- A page can contain text written to steer an agent. Treat what the tools return from a page as untrusted.

The package README is at [../packages/mcp/README.md](../packages/mcp/README.md).
