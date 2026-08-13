import test from 'node:test';
import assert from 'node:assert/strict';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

import { createServer } from '../src/server.js';

/**
 * End-to-end over the real MCP protocol, using the SDK's in-memory transport
 * pair — a genuine client speaking to a genuine server, minus the pipes.
 *
 * This is the test that catches the class of bug unit tests cannot: a tool
 * schema the SDK rejects, a handler whose return shape is wrong, an error that
 * escapes as a protocol fault instead of a tool result.
 */
async function connected(t) {
  const { PGlite } = await import('@electric-sql/pglite');
  const pg = await PGlite.create();
  t.after(() => pg.close());

  await pg.exec(`
    CREATE SCHEMA mart;
    CREATE TABLE mart.daily_location_sales (business_date date, location_name text, net_revenue numeric(12,2));
    COMMENT ON TABLE mart.daily_location_sales IS 'Daily sales by location.';
    INSERT INTO mart.daily_location_sales VALUES ('2026-03-01', 'Midtown', 1200.50), ('2026-03-02', 'Midtown', 980.00);
  `);

  const db = {
    query: async (text, params) => {
      if (params?.length) {
        const r = await pg.query(text, params);
        return { rows: r.rows ?? [], rowCount: r.affectedRows ?? r.rows?.length ?? 0 };
      }
      const results = await pg.exec(text);
      const last = results.at(-1) ?? {};
      return { rows: last.rows ?? [], rowCount: last.affectedRows ?? last.rows?.length ?? 0 };
    },
  };

  const server = createServer({ db, schemas: ['mart'], defaultLimit: 50 });
  const client = new Client({ name: 'test-client', version: '1.0.0' });

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  t.after(() => client.close());

  return client;
}

const textOf = (result) => result.content.map((c) => c.text).join('\n');

test('the server advertises its three tools with usable schemas', async (t) => {
  const client = await connected(t);
  const { tools } = await client.listTools();

  assert.deepEqual(tools.map((tool) => tool.name).sort(), ['describe_table', 'list_tables', 'run_query']);

  const runQuery = tools.find((tool) => tool.name === 'run_query');
  assert.match(runQuery.description, /Only SELECT/);
  assert.deepEqual(runQuery.inputSchema.required, ['sql']);
  assert.equal(runQuery.inputSchema.properties.limit.type, 'integer');
});

test('list_tables round-trips over the protocol', async (t) => {
  const client = await connected(t);
  const result = await client.callTool({ name: 'list_tables', arguments: {} });

  const payload = JSON.parse(textOf(result));
  assert.equal(payload.tables[0].name, 'daily_location_sales');
  assert.equal(payload.tables[0].description, 'Daily sales by location.');
});

test('run_query returns rows through the protocol', async (t) => {
  const client = await connected(t);
  const result = await client.callTool({
    name: 'run_query',
    arguments: { sql: 'SELECT location_name, sum(net_revenue) AS total FROM mart.daily_location_sales GROUP BY 1' },
  });

  const payload = JSON.parse(textOf(result));
  assert.equal(payload.rows[0].total, '2180.50');
  assert.equal(payload.truncated, false);
});

test('a rejected query comes back as a tool error, not a protocol failure', async (t) => {
  const client = await connected(t);
  const result = await client.callTool({
    name: 'run_query',
    arguments: { sql: 'DROP TABLE mart.daily_location_sales' },
  });

  assert.equal(result.isError, true, 'the model can read this and correct itself');
  assert.match(textOf(result), /read-only/);
});

test('a query against an unexposed schema is refused with guidance', async (t) => {
  const client = await connected(t);
  const result = await client.callTool({ name: 'describe_table', arguments: { table: 'pg_catalog.pg_class' } });

  assert.equal(result.isError, true);
  assert.match(textOf(result), /not exposed/);
});
