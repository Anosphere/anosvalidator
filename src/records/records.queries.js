import { LEFT, appendLine, leftBody } from '../daddy/daddy.queries.js';
import { query } from '../db/pool.js';

/**
 * SQL for logs and archives: where a row goes when it leaves
 * assisted_transfers, escrow_transfers or fund_proposals (db/schema.sql),
 * and since 2026-11-11 where a cancelled locked transfer's row goes when
 * it leaves locked_transactions (docs/schemas.md section 28).
 * The two tables have the same columns; a move is one database transaction
 * on `client`, a connection checked out of the pool: the insert of the row
 * and its child rows as one JSON record, then the row's `left` line in the
 * daddy table (src/daddy/daddy.queries.js), whose trigger deletes them.
 * Every validator does every move for itself, so the copies stay identical. Since
 * 2026-11-08 the archives are read too: findArchivedProposals and
 * findArchivedProposal, the decided fund proposals the fund proposal reads
 * answer (docs/schemas.md section 25).
 *
 * Ids are Buffers of 32 raw bytes, matching the BYTEA columns. Table names
 * come from SOURCES below, a fixed table, never from a request, so they are
 * safe to put into the SQL text.
 */

/** Where moved rows go. */
export const LOGS = 'logs';
export const ARCHIVES = 'archives';

/**
 * Why a row left, as logs.outcome and archives.outcome hold it. Logs take
 * WRITTEN (an assisted or undisputed escrow transfer the round wrote),
 * USER_CANCELLED (the sender cancelled an assisted transfer or, since
 * 2026-11-11, a locked transfer, a guarded or vault one) and
 * RECEIVER_CANCELLED (the buyer cancelled an escrow). Archives take WRITTEN
 * (a fund proposal the round wrote), ARBITRATED_SUCCESS (a disputed escrow
 * the round wrote), ARBITRATED_CANCEL (two verdicts cancelled a disputed
 * escrow) and VOTE_FAILED (a proposal whose vote closed and failed).
 */
export const WRITTEN = 'written';
export const USER_CANCELLED = 'userCancelled';
export const RECEIVER_CANCELLED = 'receiverCancelled';
export const ARBITRATED_SUCCESS = 'arbitratedSuccess';
export const ARBITRATED_CANCEL = 'arbitratedCancel';
export const VOTE_FAILED = 'voteFailed';

/**
 * The tables a row may leave, each with its child table, whose rows go into
 * the record under `key` and are deleted with the row. `record` is
 * { row } for a cancelled locked transfer (locked_transactions, since
 * 2026-11-11; a written one is deleted, not moved) and for an assisted
 * transfer, { row, arbitrations } for an escrow and { row, votes } for a
 * proposal; every value is the database row as JSON (to_jsonb), so bytes
 * come out in PostgreSQL's hex text form and timestamps as ISO 8601.
 */
const SOURCES = Object.freeze({
  locked_transactions: Object.freeze({ children: null }),
  assisted_transfers: Object.freeze({ children: null }),
  escrow_transfers: Object.freeze({
    children: Object.freeze({ table: 'escrow_arbitrations', key: 'arbitrations', orderBy: 'arbitrator_account_id' }),
  }),
  fund_proposals: Object.freeze({
    children: Object.freeze({ table: 'guardian_votes', key: 'votes', orderBy: 'guardian_account_id' }),
  }),
});

/**
 * Moves the row with this transaction id out of `source` into logs, with
 * `outcome` saying why (WRITTEN, USER_CANCELLED or RECEIVER_CANCELLED). One
 * database transaction on `client`: the insert, then the row's `left` line
 * in the daddy table, whose trigger deletes the child rows and the row and
 * keeps them in the line. `at` is the moment of what takes the row out, as
 * a line carries it (src/daddy/moments.js lineMoment): the date of the
 * cancel, of the verdict or of the leader's list. With null the line
 * carries no moment and keeps nothing. Throws when there is no such row,
 * or on any database error, after rolling back.
 */
export function moveToLogs(client, source, outcome, transactionId, at) {
  return move(client, LOGS, source, outcome, transactionId, at);
}

/**
 * Moves the row with this transaction id out of `source` into archives,
 * with `outcome` saying why (WRITTEN, ARBITRATED_SUCCESS, ARBITRATED_CANCEL
 * or VOTE_FAILED). Otherwise as moveToLogs.
 */
export function moveToArchives(client, source, outcome, transactionId, at) {
  return move(client, ARCHIVES, source, outcome, transactionId, at);
}

async function move(client, target, source, outcome, transactionId, at) {
  const spec = SOURCES[source];
  if (!spec) throw new TypeError(`Rows do not leave ${source} for ${target}`);

  const children = spec.children
    ? `, '${spec.children.key}',
         (SELECT coalesce(jsonb_agg(to_jsonb(c) ORDER BY c.${spec.children.orderBy}), '[]'::jsonb)
          FROM ${spec.children.table} c WHERE c.transaction_id = t.transaction_id)`
    : '';

  await client.query('BEGIN');
  try {
    const { rowCount } = await client.query(
      `INSERT INTO ${target} (transaction_id, source, outcome, account_id, record)
       SELECT t.transaction_id, $2, $3, t.account_id, jsonb_build_object('row', to_jsonb(t)${children})
       FROM ${source} t
       WHERE t.transaction_id = $1`,
      [transactionId, source, outcome],
    );
    if (rowCount !== 1) {
      throw new Error(`no ${source} row ${transactionId.toString('hex')} to move to ${target}`);
    }
    await appendLine(LEFT, source, transactionId, leftBody(outcome, at ?? null), client);
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  }
}

/** The source of a decided fund proposal's archives row: the table it left. */
const FUND_PROPOSALS_SOURCE = 'fund_proposals';

/**
 * The fund proposals that have been decided, for the fund proposal reads
 * (docs/schemas.md section 25): the archives rows with source
 * fund_proposals (outcome WRITTEN or VOTE_FAILED), newest first by
 * created_at, `offset` rows skipped, at most `limit` rows, with created_at
 * at or after `from` and before `to` when each is not null (Date objects or
 * null; either alone works, as reads.queries.js findTransactions takes
 * them). Each row: transaction_id, outcome, record, created_at, as the
 * columns are; record is { row, votes } as move built it.
 */
export async function findArchivedProposals({ limit, offset, from, to }) {
  const { rows } = await query(
    `SELECT transaction_id, outcome, record, created_at
     FROM ${ARCHIVES}
     WHERE source = $1
       AND ($4::timestamptz IS NULL OR created_at >= $4::timestamptz)
       AND ($5::timestamptz IS NULL OR created_at < $5::timestamptz)
     ORDER BY created_at DESC
     LIMIT $2 OFFSET $3`,
    [FUND_PROPOSALS_SOURCE, limit, offset, from, to],
  );
  return rows;
}

/**
 * The archives row of one decided fund proposal (the columns as
 * findArchivedProposals gives them), or null when there is none: the id is
 * not in archives, or is there for an escrow.
 */
export async function findArchivedProposal(transactionId) {
  const { rows } = await query(
    `SELECT transaction_id, outcome, record, created_at FROM ${ARCHIVES}
     WHERE transaction_id = $1 AND source = $2`,
    [transactionId, FUND_PROPOSALS_SOURCE],
  );
  return rows.length === 0 ? null : rows[0];
}
