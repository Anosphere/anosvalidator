import { env } from '../config/env.js';
import { UNAPPROVED, leftBody } from '../daddy/daddy.queries.js';
import { query } from '../db/pool.js';
import { noteContested } from '../votes/double-spend.js';
import { HELD_TABLE_NAMES } from './held-transactions.js';

/**
 * The age limit on unapproved held rows (docs/schemas.md section 21).
 *
 * A transaction is stored in its holding table with approved = false before
 * the approval round, on the originating validator and on every peer that
 * approves it. When one validator refuses and is not voted out for it
 * (src/votes/votes.messages.js settleNoAnswers), the round ends there: the
 * originating validator never sends the proof of acceptance, and nothing
 * tells the others to drop their rows. Those rows would stay for good, and
 * since account_id is unique in every holding table, the account could send
 * nothing more through a validator that holds one. Since 2026-11-19 a row
 * whose approved mark the originating validator took back, because every
 * validator refused its proof of acceptance (src/validators/acceptance.js),
 * is unapproved too, and goes the same way.
 *
 * So every validator drops, on its own, any held row that is still
 * unapproved UNAPPROVED_AGE_LIMIT_SECONDS after it was stored
 * (env.unapprovedAgeLimitSeconds). A delete in all five tables, each row by
 * a `left` line of the daddy table that keeps nothing of it
 * (src/daddy/daddy.queries.js), with a log line. Safe because an approval round is over long
 * before the limit: the send with its timeout, the wait for an ignore vote
 * and the one re-send, then the proof, add up to well under two minutes
 * against the five minutes set in network/testnet.env; since 2026-11-19
 * the asks and the second proof of src/validators/acceptance.js can add
 * about half a minute to that, which is still far under it. A row unapproved
 * past the limit can no longer become approved, so no two validators can
 * disagree about a transaction that counts. An unapproved row has no
 * follow-ups and no child rows (a follow-up is only accepted on an approved
 * row), so the delete is one statement per table.
 *
 * The sweep runs once at boot and then every SWEEP_EVERY_MS, on every
 * validator, counted or not. Nothing waits on it: an account blocked by a
 * dead row is free again within a minute of the limit passing.
 */

/** How often the sweep runs, in milliseconds. */
const SWEEP_EVERY_MS = 60_000;

let timer = null;

/**
 * One sweep: deletes from each holding table every row older than the
 * limit and still unapproved, and logs one line per row dropped. The
 * account of each dropped row goes into the list of the double spend test
 * (src/votes/double-spend.js): the other validators drop their row of the
 * same transaction by their own timers, so for up to a minute some of them
 * still hold it and say no to that account's next transaction. Resolves
 * with the number dropped. A database error is logged, not thrown: the
 * next sweep tries again.
 */
export async function sweepUnapproved() {
  const limit = env.unapprovedAgeLimitSeconds;
  let dropped = 0;
  for (const table of HELD_TABLE_NAMES) {
    try {
      const { rows } = await query(
        `WITH old AS MATERIALIZED (
           SELECT h.transaction_id, h.account_id
           FROM ${table} h
           WHERE NOT h.approved AND h.created_at < now() - make_interval(secs => $1)
         ), gone AS (
           INSERT INTO daddy (kind, table_name, transaction_id, body)
           SELECT 'left', '${table}', old.transaction_id, $2::jsonb
           FROM old
           RETURNING transaction_id
         )
         SELECT old.transaction_id, old.account_id FROM old JOIN gone USING (transaction_id)`,
        [limit, JSON.stringify(leftBody(UNAPPROVED))],
      );
      for (const row of rows) {
        noteContested(row.account_id);
        console.log(`dropped unapproved ${table} transaction ${row.transaction_id.toString('hex')}: older than ${limit} seconds`);
      }
      dropped += rows.length;
    } catch (err) {
      console.error(`unapproved sweep of ${table} failed: ${err.message}`);
    }
  }
  return dropped;
}

/** Starts the sweep: once now, then every SWEEP_EVERY_MS. Starting it twice does nothing. */
export function startUnapprovedSweep() {
  if (timer !== null) return;
  timer = setInterval(sweepUnapproved, SWEEP_EVERY_MS);
  timer.unref();
  void sweepUnapproved();
}

/** Stops the sweep; a sweep already running finishes on its own. */
export function stopUnapprovedSweep() {
  if (timer === null) return;
  clearInterval(timer);
  timer = null;
}
