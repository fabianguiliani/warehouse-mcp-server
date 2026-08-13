import { assertReadOnly, withRowLimit, SqlPolicyError } from './sql-guard.js';

/**
 * The tools this server exposes.
 *
 * Kept separate from the MCP transport wiring so they can be unit-tested against
 * a real database without booting a protocol server — and so the same handlers
 * could be exposed over HTTP tomorrow without touching them.
 *
 * A note on tool design for models rather than humans: descriptions are written
 * to be read by the caller deciding *whether* to call, and errors are written to
 * be read by the caller deciding what to do next. "permission denied for table
 * fct_order_line" sends a model looking for a way around; "this connection only
 * exposes the mart schema — call list_tables to see what is available" sends it
 * somewhere useful.
 */

/** @typedef {{query: (text: string, params?: unknown[]) => Promise<{rows: object[], rowCount?: number}>}} Db */

const DEFAULT_LIMIT = 200;
const MAX_LIMIT = 5000;

/**
 * @param {{db: Db, schemas?: string[], defaultLimit?: number, maxLimit?: number, statementTimeoutMs?: number, log?: Function}} opts
 */
export function createTools(opts) {
  const {
    db,
    schemas = ['mart'],
    defaultLimit = DEFAULT_LIMIT,
    maxLimit = MAX_LIMIT,
    statementTimeoutMs = 15_000,
    log = () => {},
  } = opts;

  const schemaList = schemas.map((s) => `'${s.replace(/'/g, "''")}'`).join(', ');

  /** Every table and view the caller is allowed to see, with its comment. */
  async function listTables() {
    const { rows } = await db.query(`
      SELECT c.table_schema AS schema,
             c.table_name   AS name,
             c.table_type   AS type,
             obj_description(format('%I.%I', c.table_schema, c.table_name)::regclass) AS description
        FROM information_schema.tables c
       WHERE c.table_schema IN (${schemaList})
       UNION ALL
      SELECT n.nspname, c.relname, 'MATERIALIZED VIEW', obj_description(c.oid)
        FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE c.relkind = 'm' AND n.nspname IN (${schemaList})
       ORDER BY 1, 2`);

    return { tables: rows };
  }

  /**
   * Columns, types and comments for one relation.
   * @param {{table: string}} args
   */
  async function describeTable({ table }) {
    const [schema, name] = table.includes('.') ? table.split('.') : [schemas[0], table];

    if (!schemas.includes(schema)) {
      throw new ToolError(
        `schema "${schema}" is not exposed. This connection serves: ${schemas.join(', ')}. ` +
        'Call list_tables to see what is available.',
      );
    }

    const { rows } = await db.query(`
      SELECT a.attname                                   AS column,
             format_type(a.atttypid, a.atttypmod)        AS type,
             NOT a.attnotnull                            AS nullable,
             col_description(a.attrelid, a.attnum)       AS description
        FROM pg_attribute a
        JOIN pg_class     c ON c.oid = a.attrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = $1 AND c.relname = $2 AND a.attnum > 0 AND NOT a.attisdropped
       ORDER BY a.attnum`, [schema, name]);

    if (rows.length === 0) {
      throw new ToolError(`no table or view named "${schema}.${name}". Call list_tables to see what exists.`);
    }
    return { table: `${schema}.${name}`, columns: rows };
  }

  /**
   * Run a read-only query.
   * @param {{sql: string, limit?: number}} args
   */
  async function runQuery({ sql, limit = defaultLimit }) {
    const capped = Math.min(Math.max(1, Number(limit) || defaultLimit), maxLimit);

    try {
      assertReadOnly(sql);
    } catch (err) {
      if (err instanceof SqlPolicyError) {
        log({ level: 'warn', msg: 'query rejected', rule: err.rule });
        throw new ToolError(err.message);
      }
      throw err;
    }

    // Read-only transaction + statement timeout: the layers that hold even if
    // the static check above missed something.
    await db.query('BEGIN');
    try {
      await db.query('SET TRANSACTION READ ONLY');
      await db.query(`SET LOCAL statement_timeout = ${Number(statementTimeoutMs)}`);

      // Ask for one row more than the cap so we can say whether it truncated —
      // a model that does not know it saw a partial result will reason as if it
      // saw everything.
      const { rows } = await db.query(withRowLimit(sql, capped + 1));
      await db.query('COMMIT');

      const truncated = rows.length > capped;
      return {
        rows: truncated ? rows.slice(0, capped) : rows,
        rowCount: truncated ? capped : rows.length,
        truncated,
        ...(truncated ? { note: `Truncated at ${capped} rows. Add a LIMIT, or aggregate.` } : {}),
      };
    } catch (err) {
      await db.query('ROLLBACK').catch(() => {});
      // Postgres errors are informative and safe to pass through here: the role
      // cannot see anything the caller is not already allowed to see.
      throw new ToolError(`query failed: ${err.message}`);
    }
  }

  return {
    definitions: [
      {
        name: 'list_tables',
        description:
          `List every table, view and materialized view available in the ${schemas.join(', ')} schema(s), ` +
          'with its description. Call this first — it is cheap and tells you what exists.',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        handler: listTables,
      },
      {
        name: 'describe_table',
        description:
          'Show the columns, types, nullability and column comments for one table or view. ' +
          'Call this before writing a query against a relation you have not queried before.',
        inputSchema: {
          type: 'object',
          required: ['table'],
          additionalProperties: false,
          properties: {
            table: { type: 'string', description: 'Table name, optionally schema-qualified, e.g. "mart.daily_location_sales".' },
          },
        },
        handler: describeTable,
      },
      {
        name: 'run_query',
        description:
          'Run a read-only SQL SELECT against the warehouse and return rows as JSON. ' +
          'Only SELECT (and WITH ... SELECT) is permitted; a single statement per call. ' +
          `Results are capped at ${defaultLimit} rows by default and ${maxLimit} at most — ` +
          'aggregate in SQL rather than pulling rows and counting them yourself.',
        inputSchema: {
          type: 'object',
          required: ['sql'],
          additionalProperties: false,
          properties: {
            sql: { type: 'string', description: 'A single SELECT statement.' },
            limit: { type: 'integer', minimum: 1, maximum: maxLimit, description: `Row cap (default ${defaultLimit}).` },
          },
        },
        handler: runQuery,
      },
    ],
  };
}

/** An error whose message is meant to be read by the model, and is safe to be. */
export class ToolError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ToolError';
    this.isToolError = true;
  }
}
