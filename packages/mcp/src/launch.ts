import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createBrowserServer } from './browser.js';
import { createDocsServer } from './docs.js';
import { createPlatformServer } from './platform.js';
import { createSiteActionsServer } from './site-actions.js';
import { MCP_VERSION, SERVER_KINDS, type ServerKind, type ServerOptions } from './shared.js';

export const USAGE = `Usage: bonnie-mcp <server> [options]

Starts a Model Context Protocol server on standard input and output.

Servers:
  browser    Control one browser session: navigate, click, type, extract, screenshot
  platform   Administer sessions, profiles, recordings, tasks and webhooks
  docs       Search the local documentation and the OpenAPI description
  site-actions
             Find and run actions for a site

Options:
  --api-url <url>      Platform address (default: BONNIE_API_URL or http://127.0.0.1:4780)
  --api-key <key>      API key (default: BONNIE_API_KEY)
  --session-id <id>    browser: attach to this session instead of starting one
  --headless           browser: start the session without a window
  --docs <path>        docs: file or directory to search; may be repeated
  --openapi <file>     docs: OpenAPI JSON file to use instead of asking the platform
  -h, --help           Show this help
  -v, --version        Show the version
`;

export function isServerKind(value: string): value is ServerKind {
  return (SERVER_KINDS as readonly string[]).includes(value);
}

export function createServer(kind: ServerKind, options: ServerOptions = {}): McpServer {
  if (kind === 'browser') return createBrowserServer(options);
  if (kind === 'platform') return createPlatformServer(options);
  if (kind === 'site-actions') return createSiteActionsServer(options);
  return createDocsServer(options);
}

export interface ParsedServerArgs {
  kind?: ServerKind;
  options: ServerOptions;
  help: boolean;
  version: boolean;
}

/** Parses the arguments of `bonnie-mcp` and `bonnie mcp`. Throws an `Error` with a usage message on bad input. */
export function parseServerArgs(argv: readonly string[]): ParsedServerArgs {
  const parsed: ParsedServerArgs = { options: {}, help: false, version: false };
  const docsPaths: string[] = [];
  const valueOf = (flag: string, inline: string | undefined, next: () => string | undefined): string => {
    const value = inline ?? next();
    if (value === undefined || value === '') throw new Error(`Option ${flag} needs a value.`);
    return value;
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] ?? '';
    const eq = arg.startsWith('--') ? arg.indexOf('=') : -1;
    const flag = eq > 0 ? arg.slice(0, eq) : arg;
    const inline = eq > 0 ? arg.slice(eq + 1) : undefined;
    const next = (): string | undefined => {
      index += 1;
      return argv[index];
    };
    switch (flag) {
      case '-h':
      case '--help':
        parsed.help = true;
        break;
      case '-v':
      case '--version':
        parsed.version = true;
        break;
      case '--api-url':
        parsed.options.baseURL = valueOf(flag, inline, next);
        break;
      case '--api-key':
        parsed.options.apiKey = valueOf(flag, inline, next);
        break;
      case '--session-id':
        parsed.options.sessionId = valueOf(flag, inline, next);
        break;
      case '--headless':
        parsed.options.headless = true;
        break;
      case '--docs':
        docsPaths.push(valueOf(flag, inline, next));
        break;
      case '--openapi':
        parsed.options.openapiPath = valueOf(flag, inline, next);
        break;
      default:
        if (arg.startsWith('-')) throw new Error(`Unknown option ${arg}.`);
        if (parsed.kind) throw new Error(`Unexpected argument "${arg}".`);
        if (!isServerKind(arg)) throw new Error(`Unknown server "${arg}". Choose one of: ${SERVER_KINDS.join(', ')}.`);
        parsed.kind = arg;
    }
  }
  if (docsPaths.length) parsed.options.docsPaths = docsPaths;
  return parsed;
}

/** Serves on standard input and output until the client closes the stream. */
export async function runStdioServer(kind: ServerKind, options: ServerOptions = {}): Promise<void> {
  const server = createServer(kind, options);
  const transport = new StdioServerTransport();
  const closed = new Promise<void>((resolve) => {
    transport.onclose = () => resolve();
    process.stdin.once('end', () => resolve());
    process.stdin.once('close', () => resolve());
  });
  await server.connect(transport);
  await closed;
  await server.close().catch(() => undefined);
}

export interface CliStreams {
  stdout: (line: string) => void;
  stderr: (line: string) => void;
}

/**
 * Entry point shared by the `bonnie-mcp` binary and `bonnie mcp`. Returns the
 * process exit code. Standard output is reserved for the protocol once a
 * server is running, so diagnostics go to standard error.
 */
export async function runMcpCli(
  argv: readonly string[],
  streams: CliStreams = {
    stdout: (line) => void process.stdout.write(`${line}\n`),
    stderr: (line) => void process.stderr.write(`${line}\n`),
  },
): Promise<number> {
  let parsed: ParsedServerArgs;
  try {
    parsed = parseServerArgs(argv);
  } catch (error) {
    streams.stderr(`${error instanceof Error ? error.message : String(error)}\n\n${USAGE}`);
    return 2;
  }
  if (parsed.help) {
    streams.stdout(USAGE);
    return 0;
  }
  if (parsed.version) {
    streams.stdout(MCP_VERSION);
    return 0;
  }
  if (!parsed.kind) {
    streams.stderr(`Name the server to start: ${SERVER_KINDS.join(', ')}.\n\n${USAGE}`);
    return 2;
  }
  await runStdioServer(parsed.kind, parsed.options);
  return 0;
}
