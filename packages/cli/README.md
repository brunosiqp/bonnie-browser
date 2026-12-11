# @bonnie/cli

Command line client for the Bonnie platform. The binary is `bonnie`.

```sh
bonnie serve                      # run the platform without the desktop app
bonnie status
bonnie sessions create --url https://example.com --open
bonnie sessions list
bonnie sessions open <id>         # live view in the default browser
bonnie sessions end <id>
bonnie profiles list
bonnie tasks run <id> --input name=value
bonnie mcp browser                # MCP server on standard input and output (also: platform, docs, site-actions)
```

Run `bonnie --help` for every command and option.

## Configuration

| Setting  | Environment      | Flag        | Default                 |
| -------- | ---------------- | ----------- | ----------------------- |
| Address  | `BONNIE_API_URL` | `--api-url` | `http://127.0.0.1:4780` |
| API key  | `BONNIE_API_KEY` | `--api-key` | none                    |

`--json` prints machine-readable output on standard output; errors go to standard error as
`{"error":{"code","message"}}`. The exit code is `0` on success, `1` when the platform reports a failure and `2`
for wrong usage.

`bonnie serve` keeps its data in `~/.bonnie/platform` unless `--data-dir` or `BONNIE_DATA_DIR` says otherwise. The API
key is stored in the file `api-key` inside that directory; `--show-key` prints it.
