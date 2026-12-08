# MCP servers

Bonnie ships three Model Context Protocol servers. Each one speaks JSON-RPC 2.0 over standard input and output and talks to a running platform through the [REST API](api.md). An MCP client starts them as child processes.

| Server | Start with | Tools | Purpose |
|---|---|---:|---|
| `browser` | `bonnie mcp browser` | 10 | Control one session: navigate, click, type, extract, screenshot. |
| `platform` | `bonnie mcp platform` | 23 | Administer sessions, profiles, recordings, tasks and webhooks. |
| `docs` | `bonnie mcp docs` | 4 | Search local documentation and the OpenAPI description. |

## Client configuration

### With the installed app

The installed desktop app carries the command line client at `<install dir>\resources\cli\bonnie.cmd`. The Connect tab of `bonnie://dashboard` prints a ready configuration with the real path and address. It has this shape:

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
    }
  }
}
```

Replace `<your key>` with the API key from the same tab. The desktop app has to be running, because the servers call its platform.

### From a clone or with `bonnie serve`

When `bonnie` is on the `PATH`, use `"command": "bonnie"`. `examples/mcp/mcp-config.json` is a complete file for that case.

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

## Behaviour

- Every tool declares a JSON Schema for its input.
- A failure comes back as a tool error with a message that says what to change.
- When the platform lacks a route (HTTP `404` for the route itself, or `501`), the tool reports a missing feature.

## Safety notes

- The API key in the configuration gives the MCP client control of agent sessions. To give an agent a narrower key, use [agent access pairing](agent-platform.md#agent-access-pairing).
- Sessions started by the `browser` server are agent sessions. They do not see the cookies, history or passwords of your personal profile.
- A page can contain text written to steer an agent. Treat what the tools return from a page as untrusted.

The package README is at [../packages/mcp/README.md](../packages/mcp/README.md).
