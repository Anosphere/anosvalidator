import { locateAttachment } from '../attachments/attachments.service.js';
import { decodeDigest } from '../crypto/hash.js';
import { findHeld } from '../held-transactions/held-transactions.js';
import { sendAttachmentApproval, sendTransactionApproval } from '../validators/validators.messages.js';
import { wasContested } from './double-spend.js';
import { SAYS_NO, describeRefused } from './votes.messages.js';

/**
 * The vote on a validator that passes the health check and says no to a
 * transaction or to a follow-up.
 *
 * The validator that took the thing reports that validator with `refused`,
 * which names the thing (votes.messages.js settleNoAnswers), and the vote
 * request carries the same `refused`. The starter of the vote, before it
 * sends the request, and each voter then ask themselves, for each named
 * validator that passes their own health check, whether the network could
 * go on with the thing if it were not for that validator. checkRefusal is
 * that question.
 */

/**
 * This validator's own look at `validator` (a registry row), which a
 * report or a vote request names for having said no to `refused`:
 * { transactionId } for a transaction, { transactionId, attachmentId } for
 * a follow-up, the ids as hex. The caller has run the health check
 * (votes.messages.js checkReachable) and the validator has passed it.
 *
 * This validator is for the removal only when all three hold:
 *   1. it holds the thing itself: it said yes to it, or took it. A
 *      transaction is looked for in the five holding tables
 *      (held-transactions.js findHeld), a follow-up among the stored
 *      follow-ups of its transaction (attachments.service.js
 *      locateAttachment);
 *   2. the thing's account, or for a follow-up its transaction, is not in
 *      this validator's own list of the double spend test (double-spend.js);
 *   3. it sends the thing to the validator itself, from its own stored
 *      copy, as the approval that the validator which took the thing sent
 *      (validators.messages.js sendTransactionApproval,
 *      sendAttachmentApproval, each with `direct`), and the validator does
 *      not answer with its approval. An answer that never came is no such
 *      answer: a validator is not removed for it here.
 *
 * Returns what checkReachable returns, so that a vote reads both alike:
 * { reachable: false, reason, up: true } when this validator is for the
 * removal, the reason naming the thing and holding the validator's answer.
 * `up` gives the vote the higher floor, IGNORE_FLOOR_UP_PERCENT: the
 * validator passes the health check. Otherwise { reachable: true, result },
 * `result` saying which of the three did not hold, for the vote's results
 * and the log.
 *
 * A validator that answers with its approval has stored the thing by then,
 * as it does at every approval. The validator that took the thing asks it
 * once more after its wait and gets that approval again.
 */
export async function checkRefusal(validator, refused) {
  const what = describeRefused(refused);
  const stays = (result) => ({ reachable: true, result });
  const transactionId = decodeDigest(refused.transactionId);

  let answer;
  if (refused.attachmentId === undefined) {
    const held = await findHeld(transactionId);
    if (!held) return stays(`this validator does not hold ${what}`);
    if (wasContested(decodeDigest(held.ogTransaction?.payload?.accountId))) return stays(`double spend seen here: ${what}`);
    [answer] = await sendTransactionApproval({ transaction: held.ogTransaction, transactionId, peers: [validator], direct: true });
  } else {
    const attachmentId = decodeDigest(refused.attachmentId);
    const located = await locateAttachment(transactionId, attachmentId);
    if (!located) return stays(`this validator does not hold ${what}`);
    if (wasContested(transactionId)) return stays(`double spend seen here: ${what}`);
    [answer] = await sendAttachmentApproval({ attachment: located.attachment, transactionId, attachmentId, peers: [validator], direct: true });
  }

  if (answer.approved) return stays(`says yes to ${what}`);
  if (answer.noAnswer) return stays(`asked for ${what}: ${answer.reason}`);
  return { reachable: false, reason: `${SAYS_NO} ${what}: ${answer.reason}`, up: true };
}
