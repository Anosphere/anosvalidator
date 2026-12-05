import { env } from '../config/env.js';

/**
 * The list of the double spend test. A validator that passes the health
 * check and still says no to a transaction is voted out
 * (votes.messages.js settleNoAnswers, refusal.js), unless the no comes
 * from a double spend: two transactions of one account that are on their
 * way at the same moment. Every validator takes the one that reaches it
 * first and says no to the other, and each of them is right.
 *
 * No validator is asked why it said no. Each validator goes by what it saw
 * itself, and this list is where it keeps that: ids, each for KEEP_MS, in
 * the memory of the running program. Nothing of it is written to the
 * database, and a restart begins with an empty list.
 *
 * An id is the id of an account, or, for a follow-up, the id of the
 * transaction that the follow-up attaches to. Three places put one in:
 *
 *   - this validator says no to a transaction that another validator sent
 *     it, because one of its holding tables already holds a row with that
 *     transaction's id or for its account
 *     (validators.service.js receiveTransactionApproval): the account;
 *   - this validator deletes a row that was never approved
 *     (held-transactions/unapproved-sweep.js): the row's account. Each
 *     validator deletes such a row by its own timer, so for up to a minute
 *     some validators still hold it and say no to the account's next
 *     transaction;
 *   - this validator says no to a follow-up that another validator sent
 *     it, by the kind's own checks or because the place was taken when it
 *     came to store it (attachments.service.js receiveAttachmentApproval):
 *     the transaction that the follow-up attaches to.
 *
 * Three readers ask whether an id is in the list: the validator that took
 * a transaction, before it reports a validator that said no to it
 * (votes.messages.js settleNoAnswers), and the starter and each voter of
 * the vote that such a report leads to (refusal.js).
 */

/**
 * How long an id stays in the list, in milliseconds: the age limit of a
 * row that was never approved, UNAPPROVED_AGE_LIMIT_SECONDS, and two
 * minutes. A row that is never approved leaves a validator within a minute
 * after that limit, since the delete runs once a minute; the second minute
 * is for a validator that took the row later than this one.
 */
const KEEP_MS = (env.unapprovedAgeLimitSeconds + 120) * 1000;

/** The ids, as hex, each with the moment it was last put in, in milliseconds; the oldest first. */
const seen = new Map();

/** Puts `id` (32 raw bytes) into the list, or sets its moment anew. A value that is no Buffer is left out. */
export function noteContested(id) {
  if (!Buffer.isBuffer(id)) return;
  const now = Date.now();
  dropOld(now);
  const key = id.toString('hex');
  seen.delete(key);
  seen.set(key, now);
}

/** Whether `id` (32 raw bytes) was put into the list within the last KEEP_MS. */
export function wasContested(id) {
  if (!Buffer.isBuffer(id)) return false;
  dropOld(Date.now());
  return seen.has(id.toString('hex'));
}

/** Takes out every id that was put in more than KEEP_MS before `now`. */
function dropOld(now) {
  for (const [key, at] of seen) {
    if (now - at < KEEP_MS) return;
    seen.delete(key);
  }
}
