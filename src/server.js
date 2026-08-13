#!/usr/bin/env node
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { ListToolsRequestSchema, CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';

import { createTools, ToolError } from './tools.js';

/**
 * MCP server exposing a PostgreSQL warehouse to an LLM, read-only.
 *
 * The transport wiring is deliberately the thinnest file in the repo: all the
 * behaviour lives in `tools.js` and `sql-guard.js`, which are testable without
 * booting a protocol server. Protocol plumbing is the part least likely to
 * contain the bug and most likely to make tests slow.
 *
 * This uses the SDK's low-level `Server` rather than the `McpServer` helper, so
 * tool schemas stay plain JSON Schema — the wire format — instead of Zod shapes.
 * That keeps `tools.js` transport-agnostic: the same definitions could be served
 * over HTTP, or asserted against in a unit test, without the MCP SDK present.
 */

/**
 * Attach the warehouse tools to an MCP server.
 * Exported separately so tests can drive it over an in-memory transport.
 *
 * @param {{db: object, schemas?: string[], defaultLimit?: number, maxLimit?: number, statementTimeoutMs?: number, log?: Function}} opts
 * @returns {Server}
 */
export function createServer(opts) {
  const server = new Server(
    { name: 'warehouse-mcp-server', version: '1.0.0' },
    {
      capabilities: { tools: {} },
      instructions:
        'Read-only access to an analytics warehouse. Start with list_tables, then describe_table for ' +
        'anything you have not queried before, then run_query. Aggregate in SQL rather than pulling rows ' +
        'and counting them — results are capped, and a capped result will say so.',
    },
  );

  const { definitions } = createTools(opts);
  const byName = new Map(definitions.map((tool) => [tool.name, tool]));

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: definitions.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const tool = byName.get(request.params.name);
    if (!tool) return toolError(`unknown tool "${request.params.name}"`);

    try {
      const result = await tool.handler(request.params.arguments ?? {});
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
    } catch (err) {
      // A ToolError is written to be read by the model, and is safe to be.
      // Anything else could carry a connection string or an internal path, so it
      // is logged for us and generalised for the caller.
      if (err?.isToolError) return toolError(err.message);

      console.error(`[warehouse-mcp] ${tool.name} failed:`, err);
      return toolError('The tool failed unexpectedly. Try a simpler query.');
    }
  });

  return server;
}

/**
 * Failures come back as tool *results*, not protocol errors. A protocol error
 * aborts the call; a tool result the model can read lets it correct itself and
 * try again, which is the whole point of a good error message here.
 */
const toolError = (text) => ({ isError: true, content: [{ type: 'text', text }] });

/** Entry point: read config from the environment and serve over stdio. */
async function main() {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    console.error('DATABASE_URL is required.');
    console.error('Point it at a role that can only SELECT from the exposed schemas — that role is');
    console.error('the real security boundary, not anything in this process.');
    process.exit(1);
  }

  const { default: pg } = await import('pg');
  const pool = new pg.Pool({
    connectionString,
    max: Number(process.env.POOL_MAX ?? 4),
    application_name: 'warehouse-mcp-server',
    statement_timeout: Number(process.env.STATEMENT_TIMEOUT_MS ?? 15_000),
  });
  pool.on('error', (err) => console.error('[warehouse-mcp] idle client error:', err.message));

  const server = createServer({
    db: pool,
    schemas: (process.env.EXPOSED_SCHEMAS ?? 'mart').split(',').map((s) => s.trim()).filter(Boolean),
    defaultLimit: Number(process.env.DEFAULT_ROW_LIMIT ?? 200),
    maxLimit: Number(process.env.MAX_ROW_LIMIT ?? 5000),
    statementTimeoutMs: Number(process.env.STATEMENT_TIMEOUT_MS ?? 15_000),
    // stdout is the protocol channel — anything logged there corrupts the stream.
    log: (event) => console.error(`[warehouse-mcp] ${JSON.stringify(event)}`),
  });

  await server.connect(new StdioServerTransport());
  console.error('[warehouse-mcp] ready');

  const shutdown = async () => { await server.close().catch(() => {}); await pool.end().catch(() => {}); process.exit(0); };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

// Only run when executed directly, so importing this file in tests is free.
const invokedDirectly = process.argv[1] && import.meta.url === new URL(`file://${process.argv[1].replace(/\\/g, '/')}`).href;
if (invokedDirectly) await main();

export { ToolError };
