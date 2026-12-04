import { createHash } from 'node:crypto';
import { canonicalize } from '../crypto/canonical.js';
import { pool } from '../db/pool.js';
import { lockMinutesOf } from '../transfer/transfer.service.js';
import { isObject } from '../util/is-object.js';
import { countedSince, isCounted } from '../validators/join.service.js';
import { findRowsForCheck } from './daddy.queries.js';
import { CHECK_EVERY_MS, CHECK_LAG_MS } from './moments.js';

/**
 * The tables check: at every full five minutes of the clock this validator
 * hashes its seven derived tables as they would be six minutes before, the
 * check's cut (moments.js), and shows the hash on its health page
 * (src/health/health.service.js). The check of 10:20:00 hashes the tables
 * as they would be at 10:14:00. Every counted validator does the same at
 * the same moment, and for the same check every hash has to be the same.
 * The self-check reads the others' hashes once a minute and writes a line
 * when this validator's is not the one that more than half of them show
 * (tablesFinding below, src/validators/self-check.js).
 *
 * The tables as they would be at the cut. A transaction, a follow-up and
 * whatever takes a row out of its table each carry a date of their own,
 * the same on every validator. What reaches two validators a moment apart
 * is told apart by those dates, never by a validator's clock:
 *
 *   a row                 is in when its transaction's moment is not after
 *                         the cut: its createdAt, less its lock when it is
 *                         dated its lock ahead (a guarded or vault
 *                         transfer, a break-glass move out of such an
 *                         account), so that it stands where it came in;
 *   a follow-up           in a slot or a child row is in when its signedAt
 *                         is not after the cut; otherwise the slot counts
 *                         as empty and the child row as not there;
 *   a row that left       because of something dated after the cut counts
 *                         as not deleted: it is read back from the line
 *                         that took it out, which kept it
 *                         (daddy.queries.js leftBody).
 *
 * A date that cannot be read counts as older than every cut. The two
 * columns created_at and updated_at are each validator's own clock and are
 * not hashed.
 *
 * A validator shows a hash only for a cut that lies after the moment it
 * last began to count itself. Before that it cleared or dropped rows with
 * no date of what took them out (src/held-transactions/written-rows.js),
 * while the others still count those rows as not deleted, so its tables
 * could not be held against theirs.
 */

const MS_PER_MINUTE = 60_000;

/** The slots that hold a follow-up, by holding table. */
const SLOTS = Object.freeze({
  pending: [],
  locked_transactions: ['cancellation'],
  assisted_transfers: ['attestation_1', 'attestation_2', 'cancellation'],
  escrow_transfers: ['success_signature', 'cancel_signature', 'dispute_signature'],
  fund_proposals: [],
});

/** The order the tables are hashed in. */
const TABLE_ORDER = Object.freeze(Object.keys(SLOTS));

/** The time columns that are hashed: dates out of the signed transaction, the same on every validator. */
const TIME_COLUMNS = Object.freeze(['future_date', 'vote_closes_at']);

/** Whether `text` is a date after `cutMs`. A text that is no date is not: it counts as older than every cut. */
function isAfter(text, cutMs) {
  return Date.parse(text) > cutMs;
}

/**
 * The moment a row's transaction came in, by its own date, in
 * milliseconds: createdAt, less the lock for a transaction that is dated
 * its lock ahead. NaN when createdAt is no date.
 */
function rowMoment(row, accountType) {
  const payload = isObject(row.og_transaction) ? row.og_transaction.payload : undefined;
  if (!isObject(payload)) return NaN;
  return Date.parse(payload.createdAt) - lockMinutesOf(payload, accountType) * MS_PER_MINUTE;
}

/** A row or a child row without the two columns of the validator's own clock. */
function withoutOwnClock(row) {
  const rest = { ...row };
  delete rest.created_at;
  delete rest.updated_at;
  return rest;
}

/**
 * A row as it would be at `cutMs`, ready to hash: without the two columns
 * of the validator's own clock, a follow-up dated after the cut taken out
 * of its slot or of the child rows, the time columns in one form.
 */
function rowAsOf(table, row, children, cutMs) {
  const asOf = withoutOwnClock(row);
  for (const slot of SLOTS[table]) {
    if (isObject(asOf[slot]) && isAfter(asOf[slot].payload?.signedAt, cutMs)) {
      asOf[slot] = null;
      asOf[`${slot}_approved`] = false;
    }
  }
  for (const column of TIME_COLUMNS) {
    if (typeof asOf[column] === 'string') asOf[column] = new Date(asOf[column]).toISOString();
  }
  asOf.children = children
    .filter((kid) => !isAfter(kid.signature?.payload?.signedAt, cutMs))
    .map((kid) => withoutOwnClock(kid));
  return asOf;
}

/**
 * The hash of the seven tables as they would be at `cutMs`, a moment in
 * milliseconds. One read of every row, in a database transaction that sees
 * one moment. Then, table by table in TABLE_ORDER: the rows that are in at
 * the cut, each once (a row that is in its table goes before a kept one of
 * the same transaction, and of two kept ones the earlier line), ordered by
 * the transaction's moment and then by its id; each as RFC 8785 canonical
 * JSON (src/crypto/canonical.js) after the table's name. Resolves with
 * { hash (hex), rows }: the SHA-256 of all of it, and how many rows went
 * into it.
 */
export async function hashTablesAsOf(cutMs) {
  const client = await pool.connect();
  let found;
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    found = await findRowsForCheck(client, new Date(cutMs).toISOString());
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }

  const hash = createHash('sha256');
  let count = 0;
  for (const table of TABLE_ORDER) {
    const rows = new Map();
    for (const entry of found) {
      if (entry.table !== table) continue;
      const id = entry.row.transaction_id;
      if (rows.has(id)) continue;
      const moment = rowMoment(entry.row, entry.accountType);
      if (moment > cutMs) continue;
      rows.set(id, { id, moment: Number.isNaN(moment) ? -Infinity : moment, entry });
    }
    const ordered = [...rows.values()].sort((a, b) => a.moment - b.moment || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    for (const { entry } of ordered) {
      hash.update(`${table}\n${canonicalize(rowAsOf(table, entry.row, entry.children, cutMs))}\n`);
      count += 1;
    }
  }
  return { hash: hash.digest('hex'), rows: count };
}

/** The hashes of the last two checks, newest first, each { at, hash }: the check's moment as ISO 8601, and the hash as hex. */
let shown = [];

/** What the health page shows: the last two checks this validator made, newest first; empty before its first. */
export function shownTablesHashes() {
  return shown;
}

/**
 * One check, for the full five minutes `checkMs`. Nothing while this
 * validator does not count itself, or began to after the check's cut (see
 * the top of the file). One line when it is made. It never throws: an
 * error is logged as `tables check failed: <message>`, nothing is shown
 * for that check, and the next one tries again.
 */
export async function checkTables(checkMs) {
  try {
    const cutMs = checkMs - CHECK_LAG_MS;
    const since = countedSince();
    if (!isCounted() || since === null || since > cutMs) return;
    const { hash, rows } = await hashTablesAsOf(cutMs);
    const at = new Date(checkMs).toISOString();
    shown = [{ at, hash }, ...shown.filter((entry) => entry.at !== at)].slice(0, 2);
    console.log(`tables check ${at}: ${rows} row${rows === 1 ? '' : 's'} as of ${new Date(cutMs).toISOString()}, hash ${hash.slice(0, 16)}`);
  } catch (err) {
    console.log(`tables check failed: ${err.message}`);
  }
}

let timer = null;

/**
 * Starts the check: at every full CHECK_EVERY_MS of the clock, the first
 * time at the next one. Each check sets the timer for the one after it, by
 * the clock and not by counting intervals, so the checks stay on the full
 * five minutes. Starting it twice does nothing.
 */
export function startTablesCheck() {
  if (timer !== null) return;
  const arm = (after) => {
    const next = Math.max(after + CHECK_EVERY_MS, Math.ceil(Date.now() / CHECK_EVERY_MS) * CHECK_EVERY_MS);
    timer = setTimeout(() => {
      arm(next);
      void checkTables(next);
    }, Math.max(0, next - Date.now()));
    timer.unref();
  };
  arm(Math.floor(Date.now() / CHECK_EVERY_MS) * CHECK_EVERY_MS);
}

/** Stops the check; a check already running finishes on its own. */
export function stopTablesCheck() {
  if (timer === null) return;
  clearTimeout(timer);
  timer = null;
}

/** The newest check a line of tablesFinding was about (its moment as ISO 8601): a check is told of once, and none older than it after it. */
let lastTold = null;

/**
 * What the self-check learns from the others' hashes. `others` is one list
 * per counted validator whose health page was read
 * (src/garlic-chain/replay.service.js sweepHealth): what its page shows
 * under `tables`. For each check this validator shows, the newer first:
 * when more than half of those validators and this one show one hash for
 * that check and this validator's is another, the line that says so, once
 * for a check. null otherwise: no line while the hashes are the same, and
 * none while no hash is shown by more than half, which is so until that
 * many validators run this code.
 */
export function tablesFinding(others) {
  const validators = others.length + 1;
  for (const own of shown) {
    if (lastTold !== null && own.at <= lastTold) continue;
    const counts = new Map([[own.hash, 1]]);
    for (const list of others) {
      const entry = Array.isArray(list) ? list.find((e) => isObject(e) && e.at === own.at) : undefined;
      if (entry && typeof entry.hash === 'string') counts.set(entry.hash, (counts.get(entry.hash) ?? 0) + 1);
    }
    for (const [hash, count] of counts) {
      if (count * 2 > validators && hash !== own.hash) {
        lastTold = own.at;
        return `tables differ from the network's at the check of ${own.at}: own hash ${own.hash.slice(0, 16)}, `
          + `the network's ${hash.slice(0, 16)}, shown by ${count} of ${validators} counted validators`;
      }
    }
  }
  return null;
}
