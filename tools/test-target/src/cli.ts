#!/usr/bin/env node
import { startTargetApp } from "./app.js";
import { DEFAULT_CLI_PORT, SITE_NAME } from "./constants.js";

function parsePort(argv: string[]): number {
  let raw: string | undefined;
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index] ?? "";
    if (arg === "--port" || arg === "-p") raw = argv[index + 1];
    else if (arg.startsWith("--port=")) raw = arg.slice("--port=".length);
  }
  raw ??= process.env.PORT;
  if (raw === undefined || raw === "") return DEFAULT_CLI_PORT;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid port: ${raw}`);
  }
  return port;
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log(`Usage: node dist/cli.js [--port <number>]\n\nStarts the ${SITE_NAME} test target on 127.0.0.1 (default port ${DEFAULT_CLI_PORT}, 0 = random).`);
    return;
  }
  const app = await startTargetApp({ port: parsePort(argv) });
  console.log(`${SITE_NAME} test target listening on ${app.url}`);

  const shutdown = (): void => {
    app.close().then(
      () => process.exit(0),
      () => process.exit(1),
    );
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
