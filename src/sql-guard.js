/**
 * Read-only SQL policy.
 *
 * This server hands an LLM a connection to a data warehouse. That is useful and
 * it is also the most dangerous thing in the repo, so the safety model is
 * layered and the layers are ordered by how much they can be trusted:
 *
 *   1. **A read-only database role.** The real enforcement. The connection has
 *      SELECT on the mart schema and nothing else, so even a perfect bypass of
 *      everything below can only read what a dashboard could read.
 *   2. **A read-only transaction** (`SET TRANSACTION READ ONLY`) plus a
 *      statement timeout. Postgres refuses writes and kills runaway scans.
 *   3. **This module.** Static checks that reject a bad query *before* it is
 *      sent, so the model gets "only SELECT statements are allowed" instead of
 *      an opaque permission error it will try to work around.
 *
 * Layer 3 is defence in depth and a UX feature. It is deliberately not the thing
 * standing between a prompt injection and your data — a string-matching filter
 * never should be.
 */

export class SqlPolicyError extends Error {
  /** @param {string} rule @param {string} message */
  constructor(rule, message) {
    super(message);
    this.name = 'SqlPolicyError';
    this.rule = rule;
  }
}

/** Statement types that may never run, whatever the role happens to allow. */
const FORBIDDEN_STARTS = [
  'insert', 'update', 'delete', 'merge', 'truncate', 'drop', 'alter', 'create',
  'grant', 'revoke', 'copy', 'call', 'do', 'set', 'reset', 'vacuum', 'analyze',
  'cluster', 'reindex', 'refresh', 'lock', 'listen', 'notify', 'prepare',
  'execute', 'begin', 'commit', 'rollback', 'savepoint', 'comment', 'security',
];

/**
 * Functions that reach outside the database. None of these are things an
 * analytics question needs, and every one of them is a way out of the sandbox.
 */
const FORBIDDEN_FUNCTIONS = [
  'pg_read_file', 'pg_read_binary_file', 'pg_ls_dir', 'pg_stat_file',
  'lo_import', 'lo_export', 'dblink', 'dblink_exec', 'postgres_fdw_handler',
  'pg_sleep', 'pg_terminate_backend', 'pg_cancel_backend', 'pg_reload_conf',
  'set_config', 'pg_logical_slot_get_changes',
];

/**
 * Strip comments and string/identifier literals, replacing them with spaces.
 *
 * Everything downstream inspects *this* string, never the raw one. Without it,
 * `SELECT 'delete from x'` looks like a write, and — far worse — a keyword split
 * by a comment (`SEL/**\/ECT`) slips past a naive regex.
 *
 * @param {string} sql
 * @returns {string}
 */
export function stripLiteralsAndComments(sql) {
  let out = '';
  let i = 0;

  while (i < sql.length) {
    const two = sql.slice(i, i + 2);

    if (two === '--') {                        // line comment
      const end = sql.indexOf('\n', i);
      i = end === -1 ? sql.length : end;
      out += ' ';
      continue;
    }

    if (two === '/*') {                        // block comment, nestable in Postgres
      let depth = 1;
      i += 2;
      while (i < sql.length && depth > 0) {
        if (sql.slice(i, i + 2) === '/*') { depth++; i += 2; }
        else if (sql.slice(i, i + 2) === '*/') { depth--; i += 2; }
        else i++;
      }
      out += ' ';
      continue;
    }

    const ch = sql[i];

    if (ch === "'" || ch === '"') {            // string or quoted identifier
      const quote = ch;
      i++;
      while (i < sql.length) {
        if (sql[i] === quote) {
          if (sql[i + 1] === quote) { i += 2; continue; }  // doubled = escaped
          i++;
          break;
        }
        i++;
      }
      out += ' ';
      continue;
    }

    if (ch === '$') {                          // dollar-quoted body
      const tag = /^\$[A-Za-z_]*\$/.exec(sql.slice(i));
      if (tag) {
        const end = sql.indexOf(tag[0], i + tag[0].length);
        i = end === -1 ? sql.length : end + tag[0].length;
        out += ' ';
        continue;
      }
    }

    out += ch;
    i++;
  }

  return out;
}

/**
 * Validate a query against the read-only policy.
 *
 * @param {string} sql
 * @param {{maxLength?: number}} [opts]
 * @returns {{sql: string}} the original query, unchanged, if it is acceptable
 * @throws {SqlPolicyError}
 */
export function assertReadOnly(sql, opts = {}) {
  const { maxLength = 20_000 } = opts;

  if (typeof sql !== 'string' || sql.trim() === '') {
    throw new SqlPolicyError('empty', 'query is empty');
  }
  if (sql.length > maxLength) {
    throw new SqlPolicyError('too_long', `query exceeds ${maxLength} characters`);
  }

  const bare = stripLiteralsAndComments(sql);

  // One statement only. A trailing semicolon is fine; a second statement is the
  // classic way a "read-only" tool ends up executing a DELETE.
  const withoutTrailing = bare.replace(/;\s*$/, '');
  if (withoutTrailing.includes(';')) {
    throw new SqlPolicyError('multiple_statements', 'only a single statement is allowed');
  }

  const normalised = withoutTrailing.trim().toLowerCase();

  const firstWord = /^([a-z_]+)/.exec(normalised)?.[1];
  if (!firstWord) throw new SqlPolicyError('unparseable', 'query does not start with a keyword');

  if (FORBIDDEN_STARTS.includes(firstWord)) {
    throw new SqlPolicyError('not_read_only', `${firstWord.toUpperCase()} is not allowed — this connection is read-only`);
  }
  if (firstWord !== 'select' && firstWord !== 'with' && firstWord !== 'table' && firstWord !== 'values') {
    throw new SqlPolicyError('not_read_only', `only SELECT queries are allowed, got "${firstWord.toUpperCase()}"`);
  }

  // `WITH ... AS (INSERT ...) SELECT` is a writable CTE — a real and easily
  // missed way to write from something that starts with the word SELECT.
  if (/\b(insert|update|delete|merge)\s/.test(normalised)) {
    throw new SqlPolicyError('not_read_only', 'data-modifying statements are not allowed, including inside CTEs');
  }
  if (/\binto\s+(?!\s*\()/.test(normalised) && /\bselect\b[\s\S]*\binto\b/.test(normalised)) {
    throw new SqlPolicyError('not_read_only', 'SELECT ... INTO creates a table and is not allowed');
  }

  for (const fn of FORBIDDEN_FUNCTIONS) {
    if (new RegExp(`\\b${fn}\\s*\\(`).test(normalised)) {
      throw new SqlPolicyError('forbidden_function', `${fn}() is not available through this tool`);
    }
  }

  return { sql };
}

/**
 * Wrap a validated query so it cannot return more than `limit` rows.
 *
 * Wrapping rather than appending: appending `LIMIT` to a query that already has
 * one is a syntax error, and to a `UNION` it silently applies to the last branch
 * only. A subquery works in every case and cannot be argued with.
 *
 * @param {string} sql
 * @param {number} limit
 * @returns {string}
 */
export function withRowLimit(sql, limit) {
  if (!Number.isInteger(limit) || limit < 1) throw new RangeError('limit must be a positive integer');
  return `SELECT * FROM (\n${sql.replace(/;\s*$/, '')}\n) AS _guarded LIMIT ${limit}`;
}
