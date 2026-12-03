#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { resolve } from 'node:path';
import { createServer } from './server.js';

/**
 * stdio entry point.
 *
 * Usage in an agent's MCP config:
 *
 *   {
 *     "mcpServers": {
 *       "backendkit": {
 *         "command": "bkit-mcp",
 *         "args": ["--cwd", "/path/to/your/project"]
 *       }
 *     }
 *   }
 */

function flag(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index === -1 ? undefined : process.argv[index + 1];
}

async function main(): Promise<void> {
  const cwd = resolve(flag('cwd') ?? process.cwd());
  const registryPath = flag('registry');

  const { server } = createServer({ cwd, registryPath });

  // Nothing may be written to stdout: it carries the JSON-RPC stream, and a
  // stray console.log corrupts the protocol. Diagnostics go to stderr.
  process.stderr.write(`backendkit mcp server ready (cwd: ${cwd})\n`);

  await server.connect(new StdioServerTransport());
}

main().catch((error: Error) => {
  process.stderr.write(`backendkit mcp server failed: ${error.message}\n`);
  process.exit(1);
});
