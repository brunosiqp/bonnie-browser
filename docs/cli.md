# Command line

`bonnie` is the command line client of the agent platform. It can manage sessions, profiles and tasks on a running platform, run the platform by itself without the desktop app, and start the [MCP servers](mcp.md).

## Getting the command

- **Installed app:** the client is bundled at `<install dir>\resources\cli\bonnie.cmd`. Call it by its full path, or add that folder to your `PATH`.
- **From a clone:** `pnpm install` and `pnpm -r build`, then run `node packages/cli/dist/cli.js <command>`. In the examples below, `bonnie` stands for whichever of these you use.
- **Server mode:** the container image runs `bonnie serve`. See [../deploy/README.md](../deploy/README.md).

## Configuration

| Setting | Environment variable | Flag | Default |
|---|---|---|---|
| Address | `BONNIE_API_URL` | `--api-url` | `http://127.0.0.1:4780` |
| API key | `BONNIE_API_KEY` | `--api-key` | none |

In PowerShell:

```powershell
$env:BONNIE_API_KEY = '<your key>'
bonnie status
```

## Commands

```text
bonnie status                               Check that the platform answers

bonnie sessions create                      Start a browser session
    --url <url>  --headless  --profile <name>  --persist  --tag <tag>...
    --recording | --no-recording  --max-duration <minutes>  --idle-timeout <minutes>  --open
bonnie sessions list [--all] [--tag <tag>...] [--page <n>] [--limit <n>]
bonnie sessions get <id>
bonnie sessions end <id>... | --all
bonnie sessions open <id> [--read-only] [--print]

bonnie profiles list
bonnie profiles get <name>
bonnie profiles save <name> --session <id> [--description <text>]
bonnie profiles delete <name>

bonnie tasks list [--page <n>] [--limit <n>]
bonnie tasks get <id>
bonnie tasks create <name> [--file <path>] [--description <text>]
bonnie tasks run <id> [--input key=value...] [--session <id>] [--no-wait]
bonnie tasks status <run-id>
bonnie tasks delete <id>

bonnie serve [--port <n>] [--host <address>] [--data-dir <path>] [--show-key]
bonnie mcp <browser|platform|docs|site-actions> [options]
```

Global options: `--json`, `--api-url <url>`, `--api-key <key>`, `-h` or `--help`, `-v` or `--version`.

The client sends the API key to the platform in a request header. A key given with `--api-key` is visible to other programs of the same user in the process list; prefer the environment variable.

### Examples

Start a session on a page and open its live view in the default browser:

```sh
bonnie sessions create --url https://example.com --open
```

List running sessions, then end one:

```sh
bonnie sessions list
bonnie sessions end <id>
```

Save the logged-in state of a session as a profile and reuse it:

```sh
bonnie profiles save work --session <id>
bonnie sessions create --profile work --url https://example.com
```

Run a stored task with inputs and wait for the result:

```sh
bonnie tasks run <id> --input name=value
```

Start an MCP server on standard input and output. There are four: `browser`, `platform`, `docs` and `site-actions`. See [mcp.md](mcp.md).

```sh
bonnie mcp site-actions
```

## Scopes

The commands work with any key that holds the scopes of the routes they call. A key without one gets exit code `1` and a message that names the missing scope. Two cases are easy to miss:

- `sessions create --profile <name>` also needs `profiles:read`, and `profiles:write` with `--persist`.
- `tasks run --session <id>` also needs `sessions:interact`, and `sessions:cdp` when the task has `code` steps.

The primary key of the platform holds every scope. See [api.md](api.md#scopes).

## Output and exit codes

`--json` prints machine-readable JSON on standard output. Errors go to standard error as:

```json
{"error":{"code":"...","message":"..."}}
```

| Exit code | Meaning |
|---|---|
| `0` | Success |
| `1` | The platform reported a failure |
| `2` | Wrong usage |

## `bonnie serve`

`bonnie serve` runs the platform without the desktop app. Sessions use the `chromium-proc` driver, so a Chromium-family browser has to be installed, or `BONNIE_CHROMIUM` has to point at one. The `electron-tab` driver exists only inside the desktop app.

```sh
bonnie serve --show-key
```

The data directory is `~/.bonnie/platform` unless `--data-dir` or `BONNIE_DATA_DIR` says otherwise. The API key is stored in the file `api-key` inside it.

| Environment variable | Meaning |
|---|---|
| `BONNIE_HOST` | Bind address. Default `127.0.0.1`. |
| `BONNIE_PORT` | Port. Default `4780`. |
| `BONNIE_DATA_DIR` | Data directory. |
| `BONNIE_HEADLESS` | `1` or `true` makes sessions headless by default. |
| `BONNIE_CHROMIUM` | Path of the browser executable to start. |
| `BONNIE_CHROMIUM_ARGS` | Extra arguments for the browser, separated by spaces. |
| `BONNIE_ALLOWED_HOSTS` | Extra host names accepted in the `Host` header, comma separated. |
| `BONNIE_ALLOWED_ORIGINS` | Browser origins allowed to call the API, comma separated. |
| `BONNIE_FFMPEG` | Path of `ffmpeg`, for MP4 recordings. |

Binding to an address other than loopback exposes the API to the network. Put a reverse proxy that terminates TLS in front of it and keep the API key private. See [../deploy/README.md](../deploy/README.md) and [../SECURITY.md](../SECURITY.md).

The package README is at [../packages/cli/README.md](../packages/cli/README.md).
