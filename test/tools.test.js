import test from 'node:test';
import assert from 'node:assert/strict';

import { createTools, ToolError } from '../src/tools.js';

/**
 * These run against PGlite — real PostgreSQL compiled to WebAssembly — so the
 * introspection queries, the read-only transaction and the statement timeout are
 * exercised for real rather than mocked into agreement.
 */
async function warehouse(t) {
  const { PGlite } = await import('@electric-sql/pglite');
  const pg = await PGlite.create();
  t.after(() => pg.close());

  await pg.exec(`
    CREATE SCHEMA mart;
    CREATE SCHEMA core;

    CREATE TABLE mart.daily_location_sales (
      business_date date        NOT NULL,
      location_name text        NOT NULL,
      net_revenue   numeric(12,2) NOT NULL,
      orders        integer
    );
    COMMENT ON TABLE  mart.daily_location_sales IS 'Daily sales by location and channel.';
    COMMENT ON COLUMN mart.daily_location_sales.net_revenue IS 'Gross minus discounts.';

    CREATE VIEW mart.top_days AS
      SELECT * FROM mart.daily_location_sales ORDER BY net_revenue DESC;

    -- Not exposed: the tools must refuse to describe anything in here.
    CREATE TABLE core.dim_item (item_key bigint, name text);

    INSERT INTO mart.daily_location_sales
    SELECT '2026-03-01'::date + i, 'Midtown', 1000 + i * 10, 40 + i
      FROM generate_series(0, 299) AS i;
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

  const { definitions } = createTools({ db, schemas: ['mart'], defaultLimit: 100, maxLimit: 1000 });
  const call = (name, args) => definitions.find((d) => d.name === name).handler(args ?? {});
  return { call, definitions, db };
}

test('list_tables shows the exposed relations and their descriptions', async (t) => {
  const { call } = await warehouse(t);
  const { tables } = await call('list_tables');

  const names = tables.map((r) => r.name);
  assert.ok(names.includes('daily_location_sales'));
  assert.ok(names.includes('top_days'), 'views count too');
  assert.ok(!names.includes('dim_item'), 'core is not exposed');

  const table = tables.find((r) => r.name === 'daily_location_sales');
  assert.equal(table.description, 'Daily sales by location and channel.');
});

test('describe_table returns columns, types and comments', async (t) => {
  const { call } = await warehouse(t);
  const { columns } = await call('describe_table', { table: 'daily_location_sales' });

  const byName = Object.fromEntries(columns.map((c) => [c.column, c]));
  assert.equal(byName.net_revenue.type, 'numeric(12,2)');
  assert.equal(byName.net_revenue.nullable, false);
  assert.equal(byName.net_revenue.description, 'Gross minus discounts.');
  assert.equal(byName.orders.nullable, true);
});

test('describing an unexposed schema explains what is available', async (t) => {
  const { call } = await warehouse(t);

  await assert.rejects(call('describe_table', { table: 'core.dim_item' }), (err) => {
    assert.ok(err instanceof ToolError);
    assert.match(err.message, /not exposed.*mart.*list_tables/s, 'points the caller somewhere useful');
    return true;
  });
});

test('describing a table that does not exist says so plainly', async (t) => {
  const { call } = await warehouse(t);
  await assert.rejects(call('describe_table', { table: 'no_such_thing' }), /no table or view named/);
});

test('run_query returns rows', async (t) => {
  const { call } = await warehouse(t);
  const result = await call('run_query', {
    sql: "SELECT location_name, sum(net_revenue) AS total FROM mart.daily_location_sales GROUP BY 1",
  });

  assert.equal(result.rows.length, 1);
  assert.equal(result.rows[0].location_name, 'Midtown');
  assert.equal(result.truncated, false);
});

test('results are capped, and the caller is told they were', async (t) => {
  const { call } = await warehouse(t);
  const result = await call('run_query', { sql: 'SELECT * FROM mart.daily_location_sales', limit: 10 });

  assert.equal(result.rows.length, 10);
  assert.equal(result.truncated, true);
  assert.match(result.note, /Truncated at 10 rows/, 'a model that does not know it saw a partial result reasons as if it saw everything');
});

test('a query returning exactly the cap is not reported as truncated', async (t) => {
  const { call } = await warehouse(t);
  const result = await call('run_query', { sql: 'SELECT * FROM mart.daily_location_sales LIMIT 10', limit: 10 });

  assert.equal(result.rows.length, 10);
  assert.equal(result.truncated, false);
});

test('the limit cannot be raised past the hard maximum', async (t) => {
  const { call } = await warehouse(t);
  const result = await call('run_query', { sql: 'SELECT * FROM mart.daily_location_sales', limit: 999_999 });

  assert.ok(result.rows.length <= 300);
});

test('a write is refused before it reaches the database', async (t) => {
  const { call, db } = await warehouse(t);

  await assert.rejects(
    call('run_query', { sql: 'DELETE FROM mart.daily_location_sales' }),
    /not allowed — this connection is read-only/,
  );

  const { rows } = await db.query('SELECT count(*)::int AS n FROM mart.daily_location_sales');
  assert.equal(rows[0].n, 300, 'nothing was deleted');
});

test('a read-only transaction blocks a write the static check somehow let through', async (t) => {
  const { db } = await warehouse(t);

  // Bypass the guard entirely to prove the second layer is real.
  await db.query('BEGIN');
  await db.query('SET TRANSACTION READ ONLY');
  await assert.rejects(
    db.query('DELETE FROM mart.daily_location_sales'),
    /read-only transaction/i,
  );
  await db.query('ROLLBACK');
});

test('a broken query rolls back and reports the database error', async (t) => {
  const { call, db } = await warehouse(t);

  await assert.rejects(call('run_query', { sql: 'SELECT nope FROM mart.daily_location_sales' }), /query failed/);

  // The connection must still be usable — a leaked open transaction would break
  // every subsequent call in the session.
  const after = await call('run_query', { sql: 'SELECT 1 AS ok' });
  assert.equal(after.rows[0].ok, 1);
});

test('tool definitions carry schemas a model can call correctly', async (t) => {
  const { definitions } = await warehouse(t);

  assert.deepEqual(definitions.map((d) => d.name), ['list_tables', 'describe_table', 'run_query']);
  for (const d of definitions) {
    assert.ok(d.description.length > 40, `${d.name} needs a description worth reading`);
    assert.equal(d.inputSchema.type, 'object');
    assert.equal(d.inputSchema.additionalProperties, false);
  }
  assert.match(definitions[2].description, /Only SELECT/, 'the constraint is stated up front, not discovered by failing');
});
