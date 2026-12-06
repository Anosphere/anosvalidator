import { pool, query } from '../db/pool.js';

/**
 * SQL for the daddy table (db/schema.sql): every write to the five holding
 * tables and their two child tables, one line a write. The program appends
 * a line here, and the table's trigger makes the line's change in its table
 * inside the same statement. No other statement of the program inserts
 * into, updates or deletes from one of the seven tables: a change made past
 * this table would be missing from the lines the seven are derived from.
 *
 * Ids are Buffers of 32 raw bytes, matching the BYTEA column; pg sends a
 * Buffer parameter as bytea. Inside a line's body an id is hex.
 */

/** The kinds of line, as daddy.kind holds them. */
export const STORED = 'stored';
export const APPROVED = 'approved';
export const APPROVAL_TAKEN_BACK = 'approvalTakenBack';
export const FOLLOW_UP_STORED = 'followUpStored';
export const FOLLOW_UP_APPROVED = 'followUpApproved';
export const LEFT = 'left';
export const COPIED = 'copied';
export const CARRIED_OVER = 'carriedOver';

/**
 * Why a row leaves with no record of it in logs or archives, as a `left`
 * line's body.why holds it: UNAPPROVED (the sweep of a row that was never
 * approved), ALREADY_ON_CHAIN and CLEARED (the two deletes of a validator
 * that comes back, src/held-transactions/written-rows.js), and
 * NOT_THE_NETWORKS (a row that a validator takes out at a catch up of its
 * tables, because the network does not hold it or holds it otherwise,
 * tables-catch-up.js). A row that leaves for logs or archives carries that
 * move's outcome (src/records/records.queries.js), and a pending or locked
 * row that a round wrote carries `written`.
 */
export const UNAPPROVED = 'unapproved';
export const ALREADY_ON_CHAIN = 'alreadyOnChain';
export const CLEARED = 'cleared';
export const NOT_THE_NETWORKS = 'notTheNetworks';

/**
 * Appends one line and resolves with true when it was kept. The trigger
 * keeps no line whose write changed no row (a flag that was set already, a
 * slot that was taken, a row that is not there), and the insert then
 * reports no row: false. A unique violation of the holding table is thrown
 * as the database raised it, with its constraint's name. `client`,
 * optional, is a connection checked out of the pool, for a line that
 * belongs to a database transaction of the caller.
 */
export async function appendLine(kind, table, transactionId, body = {}, client = pool) {
  const { rowCount } = await client.query(
    'INSERT INTO daddy (kind, table_name, transaction_id, body) VALUES ($1, $2, $3, $4::jsonb)',
    [kind, table, transactionId, JSON.stringify(body)],
  );
  return rowCount === 1;
}

/**
 * The body of a `left` line: `why` the row leaves, and `at`, the moment of
 * what takes it out as a line carries it (moments.js lineMoment), or null
 * when that thing has no date. `keepRow` asks the trigger to keep the row
 * as it was in the line. A row is kept when a tables check may still have
 * to count it as not deleted, which needs a moment: without `at` nothing
 * is kept.
 */
export function leftBody(why, at = null, keepRow = true) {
  return at === null ? { why, keepRow: false } : { why, at, keepRow };
}

/**
 * Takes rows out of `table`, one of the five holding tables: one `left`
 * line each, in one statement. `leaving` is one { transactionId (a
 * Buffer), body } per row, the body as leftBody makes it. A row that is not
 * there gets no line.
 */
export async function appendLeftLines(table, leaving) {
  if (leaving.length === 0) return;
  await query(
    `INSERT INTO daddy (kind, table_name, transaction_id, body)
     SELECT 'left', $1, decode(e->>'id', 'hex'), e->'body'
     FROM jsonb_array_elements($2::jsonb) AS e`,
    [table, JSON.stringify(leaving.map(({ transactionId, body }) => ({ id: transactionId.toString('hex'), body })))],
  );
}

/**
 * Whether the trigger that derives the seven tables from daddy
 * (db/schema.sql, daddy_apply_line) is in the database and switched on.
 * False too when the table is not there. The server asks it once, at its
 * start (src/server.js): with lines and no trigger nothing would be
 * written to the seven tables.
 */
export async function daddyTriggerInPlace() {
  const { rows } = await query(
    `SELECT 1 FROM pg_trigger t
     WHERE t.tgrelid = to_regclass('daddy') AND t.tgname = 'daddy_apply_line' AND t.tgenabled <> 'D'`,
  );
  return rows.length === 1;
}

/** The five holding tables, each with the child table whose rows ride with its rows. */
const HOLDING_TABLES = Object.freeze([
  Object.freeze({ table: 'pending', child: null }),
  Object.freeze({ table: 'locked_transactions', child: null }),
  Object.freeze({ table: 'assisted_transfers', child: null }),
  Object.freeze({ table: 'escrow_transfers', child: Object.freeze({ table: 'escrow_arbitrations', orderBy: 'arbitrator_account_id' }) }),
  Object.freeze({ table: 'fund_proposals', child: Object.freeze({ table: 'guardian_votes', orderBy: 'guardian_account_id' }) }),
]);

/** The child rows of the row `alias`, as a JSON array in signer order, for a SELECT list. */
function childRows(child, alias) {
  return `(SELECT coalesce(jsonb_agg(to_jsonb(c) ORDER BY c.${child.orderBy}), '[]'::jsonb)
           FROM ${child.table} c WHERE c.transaction_id = ${alias}.transaction_id)`;
}

/**
 * Gives every row of the five holding tables that has no line a line of
 * its own, kind carriedOver, with the row and its child rows in the body.
 * A row has none when it was written before the table had lines: by the
 * code of before, up to the restart that brought this code. A row counts
 * as having no line too when its newest line says it left. The server
 * runs it at every start, before it takes a request (src/server.js); after
 * the first start it finds nothing. Resolves with the number of lines
 * appended.
 */
export async function carryOverHeldRows() {
  let carried = 0;
  for (const { table, child } of HOLDING_TABLES) {
    const children = child ? `, 'children', ${childRows(child, 't')}` : '';
    const { rowCount } = await query(
      `INSERT INTO daddy (kind, table_name, transaction_id, body)
       SELECT 'carriedOver', $1, t.transaction_id, jsonb_build_object('row', to_jsonb(t)${children})
       FROM ${table} t
       WHERE coalesce((SELECT d.kind FROM daddy d
                       WHERE d.transaction_id = t.transaction_id AND d.table_name = $1
                       ORDER BY d.line DESC LIMIT 1), 'left') = 'left'`,
      [table],
    );
    carried += rowCount;
  }
  return carried;
}

/**
 * What the tables check reads (tables-check.js), on `client`, a connection
 * inside one database transaction that sees one moment: every row of the
 * five holding tables, and every row that left with a moment after
 * `cutIso` (a moment as lineMoment writes it) and was kept in its line.
 * Resolves with one { table, row, children, accountType, gone } per row,
 * the rows that are in their tables first, then the kept ones by line.
 * `row` and each of `children` are the database's own JSON of a row
 * (to_jsonb): the columns by their names, bytes as \x and hex, a time as
 * ISO 8601. `accountType` is the type of the row's account, null when the
 * accounts table has none. `gone` is true for a kept row: it has left its
 * table.
 */
export async function findRowsForCheck(client, cutIso) {
  const found = [];
  for (const { table, child } of HOLDING_TABLES) {
    const children = child ? childRows(child, 't') : `'[]'::jsonb`;
    const { rows } = await client.query(
      `SELECT to_jsonb(t) AS row, ${children} AS children, a.type AS account_type
       FROM ${table} t LEFT JOIN accounts a ON a.account_id = t.account_id`,
    );
    for (const row of rows) {
      found.push({ table, row: row.row, children: row.children, accountType: row.account_type, gone: false });
    }
  }
  const { rows } = await client.query(
    `SELECT d.table_name, d.body, a.type AS account_type
     FROM daddy d
     LEFT JOIN accounts a ON a.account_id = decode(substr(d.body->'row'->>'account_id', 3), 'hex')
     WHERE d.kind = 'left' AND d.body ? 'row' AND d.body->>'at' > $1
     ORDER BY d.line`,
    [cutIso],
  );
  for (const row of rows) {
    found.push({ table: row.table_name, row: row.body.row, children: row.body.children ?? [], accountType: row.account_type, gone: true });
  }
  return found;
}

/**
 * One page of one holding table as the tables check reads it, for a
 * validator that catches up its tables (tables-catch-up.js): the rows of
 * `table` with a transaction id above `afterTransactionId` (a Buffer, or
 * null for the first page), by transaction id, at most `limit`. They are
 * the rows that are in the table, and the rows that left it with a moment
 * after `cutIso` (a moment as lineMoment writes it) and were kept in
 * their line; a transaction once, the row in its table before a kept one,
 * and of two kept ones the earlier line. Resolves with one { table, row,
 * children, accountType, gone } per row, as findRowsForCheck gives them.
 */
export async function findRowsPage(table, cutIso, afterTransactionId, limit) {
  const holding = HOLDING_TABLES.find((entry) => entry.table === table);
  if (!holding) throw new Error(`${table} is not a holding table`);
  const children = holding.child ? childRows(holding.child, 't') : `'[]'::jsonb`;
  const { rows } = await query(
    `SELECT DISTINCT ON (u.transaction_id) u.row, u.children, u.gone, a.type AS account_type
     FROM (
       SELECT t.transaction_id, to_jsonb(t) AS row, ${children} AS children, false AS gone, 0::bigint AS line
       FROM ${table} t
       WHERE ($2::bytea IS NULL OR t.transaction_id > $2)
       UNION ALL
       SELECT d.transaction_id, d.body->'row', coalesce(d.body->'children', '[]'::jsonb), true, d.line
       FROM daddy d
       WHERE d.kind = 'left' AND d.table_name = $1 AND d.body ? 'row' AND d.body->>'at' > $3
         AND ($2::bytea IS NULL OR d.transaction_id > $2)
     ) u
     LEFT JOIN accounts a ON a.account_id = decode(substr(u.row->>'account_id', 3), 'hex')
     ORDER BY u.transaction_id, u.gone, u.line
     LIMIT $4`,
    [table, afterTransactionId, cutIso, limit],
  );
  return rows.map((row) => ({ table, row: row.row, children: row.children, accountType: row.account_type, gone: row.gone }));
}

/**
 * Which of `transactionIds` (Buffers of 32 raw bytes) the own garlic chain
 * holds, as a Set of hex ids. A catch up of the tables puts no row in
 * whose transaction is written already (tables-catch-up.js).
 */
export async function findOnChain(transactionIds) {
  if (transactionIds.length === 0) return new Set();
  const { rows } = await query(
    'SELECT DISTINCT transaction_id FROM garlic_chain WHERE transaction_id = ANY($1::bytea[])',
    [transactionIds],
  );
  return new Set(rows.map((row) => row.transaction_id.toString('hex')));
}
