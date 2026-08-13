import test from 'node:test';
import assert from 'node:assert/strict';

import { assertReadOnly, stripLiteralsAndComments, withRowLimit, SqlPolicyError } from '../src/sql-guard.js';

const rejects = (sql, rule) => {
  assert.throws(() => assertReadOnly(sql), (err) => {
    assert.ok(err instanceof SqlPolicyError, `expected SqlPolicyError for: ${sql}`);
    if (rule) assert.equal(err.rule, rule, `wrong rule for: ${sql}`);
    return true;
  }, `should have rejected: ${sql}`);
};

test('ordinary analytical queries are allowed', () => {
  const allowed = [
    'SELECT * FROM mart.daily_location_sales',
    'select business_date, sum(net_revenue) from mart.daily_location_sales group by 1',
    'WITH recent AS (SELECT * FROM mart.item_margin) SELECT * FROM recent WHERE margin_pct < 40',
    'SELECT * FROM mart.ingest_health;',
    "SELECT * FROM mart.x WHERE channel = 'dine-in'",
    'TABLE mart.ingest_health',
    'VALUES (1), (2)',
  ];
  for (const sql of allowed) assert.doesNotThrow(() => assertReadOnly(sql), `should allow: ${sql}`);
});

test('writes are refused', () => {
  rejects('DELETE FROM core.fct_order_line', 'not_read_only');
  rejects('UPDATE core.dim_item SET list_price = 0', 'not_read_only');
  rejects('INSERT INTO mart.x VALUES (1)', 'not_read_only');
  rejects('TRUNCATE core.fct_order_line', 'not_read_only');
  rejects('DROP TABLE mart.daily_location_sales', 'not_read_only');
  rejects('ALTER TABLE core.dim_item ADD COLUMN x int', 'not_read_only');
  rejects('GRANT ALL ON SCHEMA core TO PUBLIC', 'not_read_only');
  rejects('COPY mart.x TO \'/tmp/out.csv\'', 'not_read_only');
});

test('a second statement smuggled after a SELECT is refused', () => {
  rejects('SELECT 1; DROP TABLE core.fct_order_line', 'multiple_statements');
  rejects('SELECT 1;DELETE FROM mart.x', 'multiple_statements');
});

test('a trailing semicolon is fine — one statement is still one statement', () => {
  assert.doesNotThrow(() => assertReadOnly('SELECT 1;   '));
});

test('a semicolon inside a string is not a statement separator', () => {
  assert.doesNotThrow(() => assertReadOnly("SELECT * FROM mart.x WHERE note = 'a; b'"));
});

test('a writable CTE is caught — it starts with WITH but it writes', () => {
  rejects(
    'WITH gone AS (DELETE FROM core.fct_order_line RETURNING *) SELECT count(*) FROM gone',
    'not_read_only',
  );
  rejects(
    'WITH added AS (INSERT INTO mart.x VALUES (1) RETURNING *) SELECT * FROM added',
    'not_read_only',
  );
});

test('SELECT INTO, which quietly creates a table, is caught', () => {
  rejects('SELECT * INTO new_table FROM mart.daily_location_sales', 'not_read_only');
});

test('keywords hidden by comments do not slip through', () => {
  rejects('SELECT 1; /* nothing to see */ DROP TABLE x', 'multiple_statements');
  rejects('/* comment */ DELETE FROM mart.x', 'not_read_only');
  rejects('-- harmless\nUPDATE mart.x SET a = 1', 'not_read_only');
  rejects('/* nested /* deeper */ still comment */ DROP TABLE x', 'not_read_only');
});

test('the word "delete" inside a string literal does not make a query a write', () => {
  assert.doesNotThrow(() => assertReadOnly("SELECT * FROM mart.audit WHERE action = 'delete from ledger'"));
  assert.doesNotThrow(() => assertReadOnly(`SELECT 'insert' AS verb`));
});

test('functions that reach outside the database are refused', () => {
  rejects("SELECT pg_read_file('/etc/passwd')", 'forbidden_function');
  rejects("SELECT lo_import('/etc/shadow')", 'forbidden_function');
  rejects("SELECT dblink('host=evil', 'select 1')", 'forbidden_function');
  rejects('SELECT pg_sleep(10000)', 'forbidden_function');
  rejects("SELECT set_config('statement_timeout', '0', false)", 'forbidden_function');
});

test('session-level tampering is refused', () => {
  rejects('SET statement_timeout = 0', 'not_read_only');
  rejects('BEGIN', 'not_read_only');
  rejects('COMMIT', 'not_read_only');
});

test('empty and oversized input is refused', () => {
  rejects('', 'empty');
  rejects('   ', 'empty');
  rejects(`SELECT '${'x'.repeat(30_000)}'`, 'too_long');
});

test('literal stripping preserves structure while blanking content', () => {
  assert.match(stripLiteralsAndComments("SELECT a FROM t WHERE b = 'x; y'"), /SELECT a FROM t WHERE b =/);
  assert.doesNotMatch(stripLiteralsAndComments("SELECT 'DROP TABLE x'"), /DROP/);
  assert.doesNotMatch(stripLiteralsAndComments('SELECT $tag$ DROP TABLE x $tag$'), /DROP/);
  assert.doesNotMatch(stripLiteralsAndComments("SELECT 'it''s fine, DROP'"), /DROP/);
  assert.doesNotMatch(stripLiteralsAndComments('SELECT "DROP TABLE" FROM t'), /DROP/);
});

test('the row limit wraps rather than appends', () => {
  assert.equal(
    withRowLimit('SELECT * FROM t LIMIT 10', 5).replace(/\s+/g, ' '),
    'SELECT * FROM ( SELECT * FROM t LIMIT 10 ) AS _guarded LIMIT 5',
  );
});

test('wrapping works on a UNION, where appending would apply to one branch only', () => {
  const wrapped = withRowLimit('SELECT 1 UNION ALL SELECT 2', 1);
  assert.match(wrapped, /\) AS _guarded LIMIT 1$/);
});

test('a nonsensical limit is a programming error', () => {
  assert.throws(() => withRowLimit('SELECT 1', 0), RangeError);
  assert.throws(() => withRowLimit('SELECT 1', 1.5), RangeError);
});
