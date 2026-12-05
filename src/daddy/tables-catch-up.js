import { env } from '../config/env.js';
import { decodeDigest } from '../crypto/hash.js';
import { pool } from '../db/pool.js';
import { HELD_ROW_TABLES, checkStoredRow } from '../held-transactions/held-rows.service.js';
import { isObject } from '../util/is-object.js';
import { refuseRows } from '../validators/ignore-list.js';
import { postToValidators } from '../validators/validators.client.js';
import { findActiveValidator } from '../validators/validators.queries.js';
import { signPayload, verifyPayloadSignature } from '../validators/validators.signing.js';
import { COPIED, LEFT, NOT_THE_NETWORKS, appendLine, findOnChain, findRowsPage, leftBody } from './daddy.queries.js';
import { CHECK_LAG_MS } from './moments.js';
import { hashOf, isInAt, readTablesAsOf, rowsAsOf, shownTablesHashes } from './tables-check.js';

/**
 * The catch up of the tables: what a validator does when its hash at a
 * tables check is not the one that more than half of the validators show
 * (tables-check.js; the self-check starts it, src/validators/self-check.js).
 * It asks a validator that shows that hash for its seven tables as they
 * would be at the check's cut, holds the answer against the hash, and
 * makes its own tables the same.
 *
 * The read is POST /tables-rows, a validator-to-validator message like the
 * others (src/validators/validators.messages.js): { payload, signature },
 * the payload signed as its RFC 8785 canonical bytes by the sender's P-256
 * key. Both sides are here: sendTablesRows asks one validator and checks
 * the answer, receiveTablesRows checks a request and reads a page.
 *
 * What is asked for is the part that the check hashed: the tables as they
 * would be at the cut, six minutes before the check. Whatever is newer is
 * still on its way between the validators and reaches this one as it
 * reaches every other. A row travels as the check reads it: the database's
 * own JSON of the row, every column, with its child rows and its account's
 * type, and `gone` when the row has left the answering validator's table
 * since the cut and was read back from the line that took it out.
 *
 * Nothing is taken on the answering validator's word. Every row is checked
 * as a row is checked that a joiner pulls from the leader
 * (src/held-transactions/held-rows.service.js checkStoredRow): the
 * transaction's signatures and ids, and every stored follow-up's
 * signatures. Then all the rows are hashed as the check hashes them, and
 * the hash has to be the network's. An answer with another hash changes
 * nothing, and the next validator that shows the network's hash is asked.
 * Which rows are approved rests on that hash: the validators' signed
 * approvals are checked when they arrive and are not kept.
 *
 * Making the own tables the same is three kinds of write, each a line of
 * the daddy table like every other write (daddy.queries.js):
 *
 *   a row that only the answer holds   is put in, a `copied` line, with
 *                                      every column as received, unless
 *                                      the own chain holds its transaction;
 *   a row that only this one holds     is taken out, a `left` line with
 *                                      the why NOT_THE_NETWORKS that keeps
 *                                      nothing of it;
 *   a row that both hold and differs   is replaced, those two lines in one
 *                                      database transaction.
 *
 * A row that has left a table since the cut, on either side, is compared
 * and not changed: what took it out has a date after the cut, and a later
 * check looks at that.
 */

/** payload.type of the tables rows read: the call. */
export const TABLES_ROWS = 'tablesRows';

/** payload.type of a tables rows list: the answer to that call. */
export const TABLES_ROWS_LIST = 'tablesRowsList';

/** The most pages one table is read in: a guard against an answering validator whose pages never end. */
const MOST_PAGES = 10_000;

/** A transaction id as a row's JSON carries it (\x and hex), as the 32 raw bytes. */
function idBytes(storedId) {
  return Buffer.from(storedId.slice(2), 'hex');
}

/**
 * Handles a tables rows read from another validator. Checks, in order: the
 * shape; that `limit` is at most HELD_ROWS_PAGE; that `validator` is a
 * counted validator of this validator's own registry, and that the
 * signature verifies against that row's key; that `afterTransactionId` is
 * a SHA-256 digest when it is given; that `at` is a tables check this
 * validator shows on its health page, so that it answers only for tables
 * it stands for; and that this validator has not answered the same
 * validator's read for another check within IGNORED_SECONDS
 * (src/validators/ignore-list.js refuseRows). Then reads one page of
 * `table` as it would be at that
 * check's cut (daddy.queries.js findRowsPage) and answers the rows that
 * are in at the cut. Returns { ok: true, count, receipt } with the signed
 * tables rows list, or { ok: false, reason }.
 *
 *   payload: {
 *     type:          'tablesRowsList'
 *     validatorFrom: this validator's id (the one that was asked)
 *     validatorTo:   the asker's id
 *     at:            as asked
 *     table:         as asked
 *     rows:          [ { row, children, accountType, gone }, ... ]   by transaction id
 *     next:          the transaction id to ask after for the next page, hex, or null at the table's end
 *     sentAt:        ISO 8601 timestamp
 *   }
 *   signature: { key }
 */
export async function receiveTablesRows(body) {
  const problem = checkTablesRowsShape(body);
  if (problem) return { ok: false, reason: problem };

  const { payload, signature } = body;
  if (payload.limit > env.network.heldRowsPage) {
    return { ok: false, reason: `payload.limit must be at most ${env.network.heldRowsPage}` };
  }

  const sender = await findActiveValidator(payload.validator);
  if (!sender) return { ok: false, reason: `validator ${payload.validator} is not an active validator` };
  if (sender.ignored) return { ok: false, reason: `validator ${payload.validator} is ignored` };
  const badSignature = verifyPayloadSignature(payload, signature, sender);
  if (badSignature) return { ok: false, reason: badSignature };

  const after = payload.afterTransactionId === null ? null : decodeDigest(payload.afterTransactionId);
  if (payload.afterTransactionId !== null && !after) {
    return { ok: false, reason: 'payload.afterTransactionId is not a SHA-256 digest' };
  }
  if (!shownTablesHashes().some((entry) => entry.at === payload.at)) {
    return { ok: false, reason: `this validator shows no tables check of ${payload.at}` };
  }
  const refusal = refuseRows(payload.validator, payload.at);
  if (refusal !== null) return { ok: false, reason: refusal };

  const cutMs = Date.parse(payload.at) - CHECK_LAG_MS;
  const page = await findRowsPage(payload.table, new Date(cutMs).toISOString(), after, payload.limit);
  const answer = {
    type: TABLES_ROWS_LIST,
    validatorFrom: env.validator.id,
    validatorTo: payload.validator,
    at: payload.at,
    table: payload.table,
    rows: page
      .filter((entry) => isInAt(entry, cutMs))
      .map(({ row, children, accountType, gone }) => ({ row, children, accountType, gone })),
    next: page.length < payload.limit ? null : page[page.length - 1].row.transaction_id.slice(2),
    sentAt: new Date().toISOString(),
  };
  return { ok: true, count: answer.rows.length, receipt: { payload: answer, signature: signPayload(answer) } };
}

/**
 * Asks `source` (a registry row) at POST /tables-rows for one page of
 * `table` as it would be at the cut of the check `at`, and checks the
 * answer as a receipt is checked: a 200, the shape, the signature against
 * the registry key of the validator asked, validatorFrom that validator,
 * validatorTo this one, and `at` and `table` the ones asked. Resolves with
 * { rows, next } or { reason }.
 *
 *   payload: {
 *     type:               'tablesRows'
 *     validator:          this validator's id
 *     at:                 the tables check, ISO 8601, as the health pages show it
 *     table:              one of the five holding tables
 *     afterTransactionId: hex, or null for the first page
 *     limit:              integer 1..HELD_ROWS_PAGE
 *     sentAt:             ISO 8601 timestamp
 *   }
 *   signature: { key }
 */
async function sendTablesRows(source, { at, table, afterTransactionId, limit }) {
  const payload = {
    type: TABLES_ROWS,
    validator: env.validator.id,
    at,
    table,
    afterTransactionId,
    limit,
    sentAt: new Date().toISOString(),
  };
  const [answer] = await postToValidators([source], '/tables-rows', { payload, signature: signPayload(payload) });
  if (answer.noAnswer) return { reason: `gave no answer: ${answer.reason}` };

  let parsed;
  try {
    parsed = JSON.parse(answer.body);
  } catch {
    return { reason: `answered ${answer.status}: ${answer.body.slice(0, 200)}` };
  }
  if (answer.status !== 200) {
    const error = isObject(parsed) && typeof parsed.error === 'string' ? parsed.error : answer.body.slice(0, 200);
    return { reason: `answered ${answer.status}: ${error}` };
  }
  const problem = checkTablesRowsListShape(parsed);
  if (problem) return { reason: `answered with a bad tables rows list: ${problem}` };
  const badSignature = verifyPayloadSignature(parsed.payload, parsed.signature, source);
  if (badSignature) return { reason: `answered with a bad signature: ${badSignature}` };
  if (parsed.payload.validatorFrom !== source.id) return { reason: `answered as validator ${parsed.payload.validatorFrom}` };
  if (parsed.payload.validatorTo !== env.validator.id) return { reason: `answered validator ${parsed.payload.validatorTo}` };
  if (parsed.payload.at !== at || parsed.payload.table !== table) return { reason: 'answered another check or table than the one asked' };
  return { rows: parsed.payload.rows, next: parsed.payload.next };
}

/**
 * The five holding tables of `source` as they would be at the cut of the
 * check `at`, a page at a time. Resolves with { found }, one { table, row,
 * children, accountType, gone } per row, or { reason } when a page did not
 * come.
 */
async function pullTables(source, at) {
  const found = [];
  for (const table of HELD_ROW_TABLES) {
    let after = null;
    for (let page = 0; ; page += 1) {
      const answer = await sendTablesRows(source, { at, table, afterTransactionId: after, limit: env.network.heldRowsPage });
      if (answer.reason) return { reason: `${table}: validator ${source.id} ${answer.reason}` };
      for (const { row, children, accountType, gone } of answer.rows) {
        found.push({ table, row, children, accountType, gone: gone === true });
      }
      if (answer.next === null) break;
      if (page >= MOST_PAGES || (after !== null && answer.next <= after)) {
        return { reason: `${table}: the pages of validator ${source.id} do not come to an end` };
      }
      after = answer.next;
    }
  }
  return { found };
}

/** The first row of `found` that does not pass checkStoredRow, as a reason, or null when every row passes. */
async function firstBadRow(found) {
  for (const { table, row, children } of found) {
    const checked = await checkStoredRow(table, row, children);
    if (!checked.ok) return `${table}: ${checked.reason}`;
  }
  return null;
}

/**
 * The catch up for one tables check. `at` is the check (ISO 8601, as the
 * health pages show it), `hash` the hash that more than half of the
 * validators show for it, `sources` the ids of the validators that show
 * it, in the order they are asked. The first of them whose rows pass the
 * row checks and hash to `hash` is the one this validator makes its own
 * tables the same as (makeTheSame). An answer that does not pass changes
 * nothing, with one line that says why. Resolves with { done: true,
 * source, putIn, takenOut, replaced, left } or { done: false } when no
 * validator gave the network's tables. It never throws: an error is
 * logged as `tables catch-up failed: <message>`.
 */
export async function catchUpTables({ at, hash, sources }) {
  try {
    const cutMs = Date.parse(at) - CHECK_LAG_MS;
    for (const id of sources) {
      const source = await findActiveValidator(id);
      if (!source || source.ignored) continue;

      const pulled = await pullTables(source, at);
      if (pulled.reason) {
        console.log(`tables catch-up: ${pulled.reason}`);
        continue;
      }
      const bad = await firstBadRow(pulled.found);
      if (bad) {
        console.log(`tables catch-up: validator ${id} sent a row that does not pass: ${bad}`);
        continue;
      }
      const theirs = rowsAsOf(pulled.found, cutMs);
      const got = hashOf(theirs);
      if (got !== hash) {
        console.log(`tables catch-up: the rows of validator ${id} for the check of ${at} hash to ${got.slice(0, 16)}, not to the network's ${hash.slice(0, 16)}; nothing is changed`);
        continue;
      }

      const changed = await makeTheSame(theirs, cutMs);
      console.log(
        `tables catch-up from validator ${id} for the check of ${at}: ${changed.putIn} put in, ${changed.takenOut} taken out, ` +
          `${changed.replaced} replaced${changed.left > 0 ? `, ${changed.left} left as ${changed.left === 1 ? 'it is' : 'they are'}` : ''}`,
      );
      return { done: true, source: id, ...changed };
    }
    console.log(`tables catch-up for the check of ${at}: no validator gave the network's tables; nothing is changed`);
    return { done: false };
  } catch (err) {
    console.log(`tables catch-up failed: ${err.message}`);
    return { done: false };
  }
}

/**
 * Makes this validator's tables as they would be at `cutMs` the same as
 * `theirs`, the network's rows at that cut as rowsAsOf gives them. The own
 * rows are read as the check reads them and held against `theirs` by table
 * and transaction id, in the form that is hashed. The rows are taken out
 * first, then replaced, then put in, so that an account's wrong row has
 * gone before its right one comes. One line for each row. A row that the
 * database refuses (the account holds another waiting row by now) is left,
 * with its line. Resolves with { putIn, takenOut, replaced, left }.
 */
async function makeTheSame(theirs, cutMs) {
  const own = rowsAsOf(await readTablesAsOf(cutMs), cutMs);
  const key = ({ table, id }) => `${table} ${id}`;
  const mine = new Map(own.map((row) => [key(row), row]));
  const network = new Map(theirs.map((row) => [key(row), row]));

  const takeOut = [];
  const replace = [];
  let putIn = [];
  let left = 0;
  for (const [name, row] of mine) {
    const other = network.get(name);
    if (other === undefined) {
      if (row.entry.gone) left += 1;
      else takeOut.push(row);
    } else if (other.text !== row.text) {
      if (row.entry.gone || other.entry.gone) left += 1;
      else replace.push(other);
    }
  }
  for (const [name, row] of network) {
    if (mine.has(name)) continue;
    if (row.entry.gone) left += 1;
    else putIn.push(row);
  }
  const onChain = await findOnChain(putIn.map((row) => idBytes(row.id)));
  left += putIn.filter((row) => onChain.has(row.id.slice(2))).length;
  putIn = putIn.filter((row) => !onChain.has(row.id.slice(2)));

  const copiedBody = ({ row, children }) => (children.length > 0 ? { row, children } : { row });
  const counts = { putIn: 0, takenOut: 0, replaced: 0, left };

  for (const row of takeOut) {
    if (await appendLine(LEFT, row.table, idBytes(row.id), leftBody(NOT_THE_NETWORKS))) {
      counts.takenOut += 1;
      console.log(`tables catch-up: took out ${row.table} transaction ${row.id.slice(2)}: the network does not hold it`);
    }
  }
  for (const row of replace) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await appendLine(LEFT, row.table, idBytes(row.id), leftBody(NOT_THE_NETWORKS), client);
      await appendLine(COPIED, row.table, idBytes(row.id), copiedBody(row.entry), client);
      await client.query('COMMIT');
      counts.replaced += 1;
      console.log(`tables catch-up: replaced ${row.table} transaction ${row.id.slice(2)} with the network's row`);
    } catch (err) {
      await client.query('ROLLBACK');
      counts.left += 1;
      console.log(`tables catch-up: ${row.table} transaction ${row.id.slice(2)} is not replaced: ${err.message}`);
    } finally {
      client.release();
    }
  }
  for (const row of putIn) {
    try {
      await appendLine(COPIED, row.table, idBytes(row.id), copiedBody(row.entry));
      counts.putIn += 1;
      console.log(`tables catch-up: put in ${row.table} transaction ${row.id.slice(2)}`);
    } catch (err) {
      counts.left += 1;
      console.log(`tables catch-up: ${row.table} transaction ${row.id.slice(2)} is not put in: ${err.message}`);
    }
  }
  return counts;
}

/** Returns a description of the first structural problem with a tables rows read, or null. */
export function checkTablesRowsShape(body) {
  if (!isObject(body)) return 'body must be a JSON object';
  if (!isObject(body.payload)) return 'payload must be an object';
  if (!isObject(body.signature)) return 'signature must be an object';

  const { payload, signature } = body;
  if (payload.type !== TABLES_ROWS) return `payload.type must be "${TABLES_ROWS}"`;
  if (!Number.isInteger(payload.validator) || payload.validator < 1) return 'payload.validator must be a positive integer';
  if (typeof payload.at !== 'string') return 'payload.at must be a string';
  if (!HELD_ROW_TABLES.includes(payload.table)) return `payload.table must be one of ${HELD_ROW_TABLES.join(', ')}`;
  if (payload.afterTransactionId !== null && typeof payload.afterTransactionId !== 'string') {
    return 'payload.afterTransactionId must be a string or null';
  }
  if (!Number.isInteger(payload.limit) || payload.limit < 1) return 'payload.limit must be a positive integer';
  if (typeof payload.sentAt !== 'string') return 'payload.sentAt must be a string';
  if (typeof signature.key !== 'string') return 'signature.key must be a string';
  return null;
}

/** Returns a description of the first structural problem with a tables rows list, or null. */
function checkTablesRowsListShape(receipt) {
  if (!isObject(receipt)) return 'receipt must be a JSON object';
  if (!isObject(receipt.payload)) return 'payload must be an object';
  if (!isObject(receipt.signature)) return 'signature must be an object';

  const { payload, signature } = receipt;
  if (payload.type !== TABLES_ROWS_LIST) return `payload.type must be "${TABLES_ROWS_LIST}"`;
  if (!Number.isInteger(payload.validatorFrom)) return 'payload.validatorFrom must be an integer';
  if (!Number.isInteger(payload.validatorTo)) return 'payload.validatorTo must be an integer';
  if (typeof payload.at !== 'string') return 'payload.at must be a string';
  if (typeof payload.table !== 'string') return 'payload.table must be a string';
  if (!Array.isArray(payload.rows)) return 'payload.rows must be an array';
  for (const [i, entry] of payload.rows.entries()) {
    if (!isObject(entry) || !isObject(entry.row) || !Array.isArray(entry.children)) {
      return `payload.rows[${i}] must hold an object row and an array children`;
    }
    if (typeof entry.row.transaction_id !== 'string' || !/^\\x[0-9a-f]{64}$/.test(entry.row.transaction_id)) {
      return `payload.rows[${i}].row.transaction_id must be a SHA-256 digest as the database writes one`;
    }
  }
  if (payload.next !== null && (typeof payload.next !== 'string' || !/^[0-9a-f]{64}$/.test(payload.next))) {
    return 'payload.next must be a SHA-256 digest or null';
  }
  if (typeof payload.sentAt !== 'string') return 'payload.sentAt must be a string';
  if (typeof signature.key !== 'string') return 'signature.key must be a string';
  return null;
}
