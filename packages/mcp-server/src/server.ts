import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { BRAND } from '@bkit/brand';
import { TOOL_DEFINITIONS, callTool, createContext, type ToolContext } from './tools.js';

export interface ServerOptions {
  /** Project directory the agent is working in. */
  cwd: string;
  /** Optional component directory, e.g. a team's private registry. */
  registryPath?: string;
}

/**
 * The MCP server.
 *
 * Exposes a small, fixed set of tools rather than the whole registry API. An
 * agent gets discovery, compatibility checking, planning and — after explicit
 * user approval — installation. It does not get a way to run commands.
 */
export function createServer(options: ServerOptions): {
  server: Server;
  context: ToolContext;
} {
  const context = createContext(options.cwd, options.registryPath);

  const server = new Server(
    { name: `${BRAND.bin}-mcp`, version: '0.1.0' },
    { capabilities: { tools: {} } },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: TOOL_DEFINITIONS.map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema,
    })),
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params;

    try {
      const result = await callTool(context, name, args ?? {});

      return {
        content: [{ type: 'text' as const, text: JSON.stringify(result, null, 2) }],
        // Surface tool-level refusals (missing approval, conflicts) as errors
        // so the agent treats them as something to act on rather than data to
        // summarise and move past.
        isError: typeof result['error'] === 'string',
      };
    } catch (error) {
      return {
        content: [
          {
            type: 'text' as const,
            text: JSON.stringify({ error: (error as Error).message }, null, 2),
          },
        ],
        isError: true,
      };
    }
  });

  return { server, context };
}
