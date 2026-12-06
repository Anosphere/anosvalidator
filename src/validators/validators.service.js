import { ACCOUNT_CREATION, verifyCreateAccount, writeApproved } from '../accounts/accounts.service.js';
import { env } from '../config/env.js';
import { canonicalize } from '../crypto/canonical.js';
import { decodeDigest, digestMatches } from '../crypto/hash.js';
import { findReadyAssistedIds } from '../assisted-transfers/assisted-transfers.queries.js';
import { findReadyEscrowIds } from '../escrow/escrow.queries.js';
import {
  FUND_PROPOSAL,
  PAYMENT_TO_FUND,
  TRANSFER_TO_FUND,
  archiveFailedProposals,
  findReadyProposalIds,
  verifyFundProposal,
  verifyPaymentToFund,
  verifyTransferToFund,
} from '../fund/fund.service.js';
import { HELD_TABLES, PENDING, findHeld, isHeldConflict } from '../held-transactions/held-transactions.js';
import { findDueIds } from '../locked-transactions/locked-transactions.queries.js';
import { findApprovedIds } from '../pending/pending.queries.js';
import { isTransferType, verifyAnosTransfer } from '../transfer/transfer.service.js';
import { isObject } from '../util/is-object.js';
import { noteContested } from '../votes/double-spend.js';
import { IGNORE } from '../votes/votes.messages.js';
import { drainReports, runVote } from '../votes/votes.service.js';
import { BREAK_VERSION, askedBreakVersion } from './break-version.js';
import { LEADER_APART, LEADER_BEHIND, LEVEL, OTHERS_DIFFER, lookAtChainEnds } from './chain-ends.js';
import { setCounted, startJoinLoop } from './join.service.js';
import {
  APPROVED_PENDING_LIST,
  FINAL_DECLARATION,
  OFFICIAL_LIST,
  PROOF_OF_ACCEPTANCE,
  READY_ANNOUNCEMENT,
  TRANSACTIONS_WRITTEN,
  TRANSACTION_APPROVAL,
  buildListReceipt,
  buildTransactionAccepted,
  buildTransactionApproved,
  checkApprovedReceipt,
  checkApprovedShape,
  sendFinalDeclaration,
  sendOfficialList,
  sendReadyAnnouncement,
} from './validators.messages.js';
import {
  findActiveValidator,
  findCountedPeers,
  findCountedValidator,
  findCountedValidators,
  findIsLeader,
  findNextCounted,
  setLeader,
} from './validators.queries.js';
import { verifyPayloadSignature } from './validators.signing.js';

/**
 * The receiving side of validator-to-validator messages. The shapes are
 * documented where each message is built, in validators.messages.js.
 *
 * Every message is accepted from a counted validator only (active and not
 * ignored, validators.queries.js); one from an ignored validator is refused
 * with `validator N is ignored`. The same message twice gets the same
 * answer: an exact repeat of an approval or a proof answers the receipt it
 * answered the first time (docs/schemas.md section 19).
 */

/**
 * The counted validator with id `id`, for a message that names its sender
 * in `field`: { validator } when the row is active and not ignored, else
 * { reason } (`<field> N is not an active validator`, or `validator N is
 * ignored`). attachments.service.js uses it for the two attachment messages.
 */
export async function findCountedSender(id, field) {
  const validator = await findActiveValidator(id);
  if (!validator) return { reason: `${field} ${id} is not an active validator` };
  if (validator.ignored) return { reason: `validator ${id} is ignored` };
  return { validator };
}

/**
 * Handles a transaction approval receipt from another validator. Checks, in
 * order:
 *   1. the shape of the receipt;
 *   2. originatingValidator is a counted validator in this validator's own
 *      registry (findCountedSender), and the signature verifies against
 *      that row's key. Keys inside the message are never used, so a message
 *      can only pass as validator N by being signed with N's private key;
 *   2b. the same approval twice: a holding table already holds this
 *      transactionId with an og_transaction equal to the one carried
 *      (canonical JSON of both). Then the approved receipt is answered
 *      again, as the first time, instead of "already pending"; a row with
 *      this id from another submission is refused by check 3 as before;
 *   3. the embedded transaction passes exactly the checks the originating
 *      validator ran, picked by its transactionType (verifyTransaction,
 *      against this validator's own database);
 *   4. the receipt's transactionId is the transaction's own;
 *   5. the transaction goes into this validator's own copy of the holding
 *      table the check named (heldIn, through the registry in
 *      held-transactions.js), approved = false, exactly as the originating
 *      validator stored it.
 * A transaction that is refused in 3 or in 5 because a holding table
 * already holds a row with its id or for its account puts that account
 * into the list of the double spend test (src/votes/double-spend.js).
 *
 * Returns { ok: true, receipt } with the signed transaction approved receipt
 * to answer with (validators.messages.js), or { ok: false, reason }.
 */
export async function receiveTransactionApproval(body) {
  const problem = checkApprovalShape(body);
  if (problem) return { ok: false, reason: problem };

  const { payload, signature } = body;

  // 2. Who sent it, and did they really.
  const sender = await findCountedSender(payload.originatingValidator, 'originatingValidator');
  if (sender.reason) return { ok: false, reason: sender.reason };
  const badSignature = verifyPayloadSignature(payload, signature, sender.validator);
  if (badSignature) return { ok: false, reason: badSignature };

  // 2b. The same approval twice answers the same receipt.
  if (await findRepeatedApproval(payload)) {
    return {
      ok: true,
      receipt: buildTransactionApproved({
        transactionId: payload.transactionId,
        validatorTo: payload.originatingValidator,
      }),
    };
  }

  // 3. The transaction itself, same checks as the originating validator.
  const transaction = await verifyTransaction(payload.transaction);
  if (!transaction.ok) {
    // Refused because a holding table already holds a row with its id or
    // for its account: the account goes into the list of the double spend
    // test (src/votes/double-spend.js). The checks before that one have
    // passed by then, so the id decodes and the signatures are the account's.
    if (isHeldConflict(transaction.reason)) noteContested(decodeDigest(payload.transaction.payload.accountId));
    return { ok: false, reason: `transaction: ${transaction.reason}` };
  }

  // 4. The receipt talks about the transaction it carries.
  if (!digestMatches(payload.transactionId, transaction.transactionId)) {
    return { ok: false, reason: 'payload.transactionId is not the id of payload.transaction' };
  }

  // 5. Store it, in the holding table the check named. The constraints are
  // the backstop for a race, as on the originating validator; a row that
  // lost such a race puts its account into the same list.
  const table = HELD_TABLES[transaction.heldIn];
  const stored = await table.insert({ ...transaction, ogTransaction: payload.transaction });
  if (!stored.inserted) {
    noteContested(transaction.accountId);
    return { ok: false, reason: `transaction: ${table.conflictReasons[stored.conflict]}` };
  }

  return {
    ok: true,
    receipt: buildTransactionApproved({
      transactionId: payload.transactionId,
      validatorTo: payload.originatingValidator,
    }),
  };
}

/**
 * Whether a holding table already holds the transaction an approval carries,
 * stored from the same submission: the row with payload.transactionId
 * (held-transactions.js findHeld) whose og_transaction is
 * payload.transaction, compared as canonical JSON.
 */
async function findRepeatedApproval(payload) {
  const transactionId = decodeDigest(payload.transactionId);
  if (!transactionId) return false;
  const held = await findHeld(transactionId);
  return held !== null && canonicalize(held.ogTransaction) === canonicalize(payload.transaction);
}

/**
 * Runs on a submission the checks the originating validator ran, picked by
 * its transactionType: verifyCreateAccount (accounts.service.js) for an
 * account creation, verifyAnosTransfer (transfer.service.js) for any of the
 * six transfer types, verifyTransferToFund, verifyPaymentToFund and
 * verifyFundProposal (fund.service.js) for a stake, a payment to the fund
 * (docs/schemas.md section 35) and a fund proposal. All
 * answer { ok: true, accountId, transactionId, heldIn, ... } or { ok: false,
 * reason }: heldIn names the holding table the transaction waits in, with
 * whatever else that table's row needs (futureDate, accountIdTo,
 * voteClosesAt, proposerWeight). An account creation always waits in
 * pending, so its heldIn is added here. Any other type is refused here,
 * before any check.
 */
async function verifyTransaction(transaction) {
  const transactionType = isObject(transaction.payload) ? transaction.payload.transactionType : undefined;
  if (transactionType === ACCOUNT_CREATION) {
    const result = await verifyCreateAccount(transaction);
    return result.ok ? { ...result, heldIn: PENDING } : result;
  }
  if (isTransferType(transactionType)) return verifyAnosTransfer(transaction);
  if (transactionType === TRANSFER_TO_FUND) return verifyTransferToFund(transaction);
  if (transactionType === PAYMENT_TO_FUND) return verifyPaymentToFund(transaction);
  if (transactionType === FUND_PROPOSAL) return verifyFundProposal(transaction);
  return {
    ok: false,
    reason: `payload.transactionType ${JSON.stringify(transactionType)} is not a transaction type this validator knows`,
  };
}

/**
 * Handles a proof of transaction acceptance from the originating validator.
 * Checks, in order:
 *   1. the shape of the proof;
 *   2. originatingValidator is a counted validator here, and the signature
 *      verifies against that row's key;
 *   3. this validator holds the transaction, in one of the five holding
 *      tables (held-transactions.js findHeld), approved or not;
 *   4. every receipt is a transaction approved receipt genuinely signed by a
 *      counted validator other than the originating one, addressed to the
 *      originating validator, for this transaction, with no validator twice;
 *   5. there is a receipt from every counted validator other than the
 *      originating one.
 * The registry is read once, up front; 2, 4 and 5 all work from that one
 * snapshot. If all of it holds, this validator's row, in whichever table
 * holds the transaction, is marked approved; a row approved already (the
 * same proof twice, or since 2026-11-19 the second proof of one
 * transaction, with other receipts: acceptance.js) leaves the mark false,
 * which is no refusal, and the accepted receipt is answered either way.
 *
 * Returns { ok: true, receipt } with the signed transaction accepted receipt
 * to answer with (validators.messages.js), or { ok: false, reason }.
 */
export async function receiveProofOfAcceptance(body) {
  const problem = checkProofShape(body);
  if (problem) return { ok: false, reason: problem };

  const { payload, signature } = body;

  // 2. Who sent it, and did they really.
  const validators = await findCountedValidators();
  const sender = validators.get(payload.originatingValidator);
  if (!sender) {
    const known = await findCountedSender(payload.originatingValidator, 'originatingValidator');
    return { ok: false, reason: known.reason ?? `validator ${payload.originatingValidator} is ignored` };
  }
  const badSignature = verifyPayloadSignature(payload, signature, sender);
  if (badSignature) return { ok: false, reason: badSignature };

  // 3. A transaction we know, in whichever holding table has it.
  const transactionId = decodeDigest(payload.transactionId);
  if (!transactionId) return { ok: false, reason: 'payload.transactionId is not a SHA-256 digest' };
  const held = await findHeld(transactionId);
  if (!held) return { ok: false, reason: 'no held transaction with this transactionId' };

  // 4. Each receipt, and who it is from.
  const seen = new Set();
  for (const [i, receipt] of payload.receipts.entries()) {
    const shape = checkApprovedShape(receipt);
    if (shape) return { ok: false, reason: `receipts[${i}]: ${shape}` };

    const from = validators.get(receipt.payload.validatorFrom);
    if (!from) {
      return { ok: false, reason: `receipts[${i}]: validatorFrom ${receipt.payload.validatorFrom} is not a counted validator` };
    }
    if (from.id === payload.originatingValidator) {
      return { ok: false, reason: `receipts[${i}]: a receipt from the originating validator itself` };
    }
    if (seen.has(from.id)) {
      return { ok: false, reason: `receipts[${i}]: a second receipt from validator ${from.id}` };
    }
    const bad = checkApprovedReceipt(receipt, { from, to: payload.originatingValidator, transactionId });
    if (bad) return { ok: false, reason: `receipts[${i}]: ${bad}` };

    seen.add(from.id);
  }

  // 5. Nobody missing.
  const missing = [...validators.keys()].filter((id) => id !== payload.originatingValidator && !seen.has(id));
  if (missing.length > 0) {
    return { ok: false, reason: `no receipt from validator${missing.length > 1 ? 's' : ''} ${missing.join(', ')}` };
  }

  // Approved, in the table that holds it. The mark is false when the row
  // was approved already, by this proof's first arrival or by another
  // request that got here first: no refusal, the receipt is the same.
  await HELD_TABLES[held.table].markApproved(transactionId);
  return {
    ok: true,
    receipt: buildTransactionAccepted({
      transactionId: payload.transactionId,
      validatorTo: payload.originatingValidator,
    }),
  };
}

/** Returns a description of the first structural problem with an approval receipt, or null. */
function checkApprovalShape(body) {
  if (!isObject(body)) return 'body must be a JSON object';
  if (!isObject(body.payload)) return 'payload must be an object';
  if (!isObject(body.signature)) return 'signature must be an object';

  const { payload, signature } = body;
  if (payload.type !== TRANSACTION_APPROVAL) return `payload.type must be "${TRANSACTION_APPROVAL}"`;
  if (!Number.isInteger(payload.originatingValidator) || payload.originatingValidator < 1) {
    return 'payload.originatingValidator must be a positive integer';
  }
  if (typeof payload.transactionId !== 'string') return 'payload.transactionId must be a string';
  if (typeof payload.sentAt !== 'string') return 'payload.sentAt must be a string';
  if (!isObject(payload.transaction)) return 'payload.transaction must be an object';
  if (typeof signature.key !== 'string') return 'signature.key must be a string';
  return null;
}

/** Returns a description of the first structural problem with a proof of acceptance, or null. */
function checkProofShape(body) {
  if (!isObject(body)) return 'body must be a JSON object';
  if (!isObject(body.payload)) return 'payload must be an object';
  if (!isObject(body.signature)) return 'signature must be an object';

  const { payload, signature } = body;
  if (payload.type !== PROOF_OF_ACCEPTANCE) return `payload.type must be "${PROOF_OF_ACCEPTANCE}"`;
  if (!Number.isInteger(payload.originatingValidator) || payload.originatingValidator < 1) {
    return 'payload.originatingValidator must be a positive integer';
  }
  if (typeof payload.transactionId !== 'string') return 'payload.transactionId must be a string';
  if (typeof payload.sentAt !== 'string') return 'payload.sentAt must be a string';
  if (!Array.isArray(payload.receipts)) return 'payload.receipts must be an array';
  if (typeof signature.key !== 'string') return 'signature.key must be a string';
  return null;
}

/**
 * The ids of every transaction this validator is ready to write, as hex in
 * id order, from the five holding tables: its approved pending transactions;
 * its approved locked transactions whose future_date has passed and that
 * have no cancellation present; its approved assisted transfers with both
 * attestations approved and no cancellation present; its approved escrow
 * transfers with no cancel signature and either the success signature
 * approved or the dispute approved and two approved verdicts saying
 * success; and its approved fund proposals whose vote has closed and
 * passed the tally. Building the list also archives the closed proposals
 * whose vote failed (fund.service.js findReadyProposalIds), unless the
 * caller gives `heldFailedProposals`, an array: then they are put into it
 * and nothing is archived (leadRound). To the leader
 * round every holding table is another pending table: a ready transaction
 * is listed, ordered and written with the rest (accounts.service.js
 * writeApproved). One that becomes ready between rounds waits for the next
 * one. The hex ids are all the same length, so their string order is their
 * byte order.
 */
async function findReadyIds(heldFailedProposals) {
  return [
    ...(await findApprovedIds()),
    ...(await findDueIds()),
    ...(await findReadyAssistedIds()),
    ...(await findReadyEscrowIds()),
    ...(await findReadyProposalIds(heldFailedProposals)),
  ].sort();
}

/**
 * True while this validator is in a busy section: a round (runLeader), a
 * vote it starts (src/votes/votes.service.js startVote) or a join it leads
 * (join.service.js). The three never overlap: whoever finds the flag taken
 * returns at once, or queues its report. Whoever ends a busy section
 * drains the report queue (votes.service.js drainReports) and then calls
 * runLeader; runLeader itself drains the queue after its round.
 */
let busy = false;

/** True once the process is stopping (src/server.js): no round, vote or join starts any more. */
let stopping = false;

/** Takes the busy flag: true when it was free and is now held, false when a round, a vote or a join holds it, or once the process is stopping. */
export function takeBusy() {
  if (busy || stopping) return false;
  busy = true;
  return true;
}

/** Called by the stop: from now on takeBusy answers false. */
export function stopBusySections() {
  stopping = true;
}

/** Whether the process is stopping. */
export function isStopping() {
  return stopping;
}

/** Whether a round, a vote or a join holds the busy flag. */
export function isBusy() {
  return busy;
}

/** Releases the busy flag. The caller then drains the report queue and, unless it is runLeader, calls runLeader. */
export function releaseBusy() {
  busy = false;
}

/**
 * What every validator does after approving a transaction: if it is the
 * leader, and holds approved pending transactions, it leads one round of
 * writing (leadRound) in a busy section; otherwise nothing, and the next
 * approval asks again. The handlers call it fire-and-forget after
 * answering, the final declaration's handler too, so the next leader
 * starts at once, and so does the end of every vote and join. A busy
 * section already open makes the call return at once. After the round the
 * report queue is drained: the votes reported meanwhile run, each
 * followed by runLeader again.
 */
export async function runLeader() {
  if (!takeBusy()) return;
  try {
    await leadRound();
  } finally {
    releaseBusy();
  }
  await drainReports();
}

/** What settleRoundAnswers returns when a passed vote means the round starts again from step 1. */
const RESTART = Symbol('restart');

/**
 * One round:
 *   0. the look (chain-ends.js lookAtChainEnds): every counted peer's
 *      chain end, the position and the record hash of its last link, read
 *      from its health and compared with this validator's own, before
 *      anything is sent. Nothing is written while they differ: a
 *      difference is logged, `chain ends differ: <the groups>`, and
 *      settled by settleChainEnds before step 1, after which the round
 *      starts again or ends. With the chain ends level, the peers that
 *      the look found on a lower break version than this validator asks
 *      for (break-version.js) are logged, `validator N shows a lower
 *      break version than this validator asks for, M`, and named in one
 *      ignore vote (votes.service.js runVote, which holds the higher
 *      floor for a validator that is up): passed, the round starts again
 *      without them; not passed, `the round goes on`, with them. Then
 *      the peers whose tables the look found off at two checks in a row
 *      (src/daddy/tables-check.js) are logged, `validator N shows tables
 *      that are not the network's at two checks in a row`, and named in
 *      one ignore vote the same way. The look runs again whenever the
 *      round starts again;
 *   1. the ready announcement goes to every counted peer; each answers
 *      with its approved pending list (findReadyIds: approved pending
 *      transactions and due locked ones), in id order. A peer archives a
 *      fund proposal whose vote failed while it builds that list. Once
 *      this validator asks its own break version of the others
 *      (break-version.js), it does not do so while it builds its own list
 *      at the top of the round: it holds such a proposal and archives it
 *      here, right after the announcement has gone out and before the
 *      answers are settled. So a leader whose list is empty sends no
 *      announcement and archives nothing, and no leader archives such a
 *      proposal alone. Before that moment it archives it while it builds
 *      its own list, as the code of before does;
 *   2. the official list is the ids every one of those lists and this one
 *      holds, in id order;
 *   3. the official list goes to every counted peer; each writes what it
 *      holds of it and answers with the ids it wrote; this validator writes
 *      its own;
 *   4. this validator's own registry moves is_leader to the next counted
 *      validator by id (wrapping round, validators.queries.js
 *      findNextCounted), so an announcement from the new leader is never
 *      refused here; then the final declaration naming it goes to every
 *      counted peer.
 * A peer that gives no answer at step 1 or 3, or refuses, is logged with
 * its reason at once and voted on inside this busy section
 * (settleRoundAnswers; the vote drops a refusing peer that passes the
 * health check, and its refusal then ends the round). At step 3 the
 * official list goes to such a peer once more first, before any vote: a
 * peer that wrote at the first send answers the second with an empty list
 * and writes nothing twice (writeApproved finds no approved row), and only
 * a peer that fails both sends is voted on. A peer that answers 200 with
 * fewer ids than this validator wrote is not sent to again: its own
 * self-check finds it behind (self-check.js). A passed vote starts the
 * round again from step 1 with the ignored peer out of the sends (the
 * peers that already wrote have those ids out of their lists and the
 * official list is the overlap, so nothing is written twice; this
 * validator's own write of step 3 comes before the vote, so it stands with
 * theirs); a failed vote sends that step's call once more to a peer that
 * gave no answer, and no answer again ends the round with a line, as a
 * refusal does. No answer to the final declaration is logged only: the
 * leadership has moved, and the new leader meets the silent validator on
 * its next call.
 */
async function leadRound() {
  for (;;) {
    if (!(await findIsLeader(env.validator.id))) return;
    // The fund proposals whose vote failed are held, not archived, once
    // this validator asks its own break version of the others (step 1).
    const failedProposals = askedBreakVersion() === BREAK_VERSION ? [] : undefined;
    const own = await findReadyIds(failedProposals);
    if (own.length === 0) return;

    // 0. The look (chain-ends.js): every counted validator's chain end,
    // before anything is sent. Nothing is written while they differ.
    const look = await lookAtChainEnds();
    if (look.finding !== LEVEL) {
      console.log(`chain ends differ: ${look.line}`);
      if ((await settleChainEnds(look)) === RESTART) continue;
      return;
    }

    // The validators that show a lower break version than this one asks
    // for (break-version.js): one ignore vote names them all, and a named
    // validator has no vote in it. Passed, the round starts again without
    // them. Not passed, or below the floor for a validator that is up, the
    // round goes on with them.
    if (look.lowerBreakVersion.length > 0) {
      const ids = look.lowerBreakVersion;
      console.log(`validator${ids.length > 1 ? 's' : ''} ${ids.join(', ')} show${ids.length > 1 ? '' : 's'} a lower break version than this validator asks for, ${look.asked}`);
      if ((await runVote(ids, IGNORE)).passed) {
        console.log('the round starts again');
        continue;
      }
      console.log('the round goes on');
    }

    // The validators whose tables the look found off at two checks in a
    // row (src/daddy/tables-check.js): one ignore vote names them all, as
    // above. One that has taken itself out by now is voted on as a
    // validator that does not count itself.
    if (look.tablesOff.length > 0) {
      const ids = look.tablesOff;
      console.log(`validator${ids.length > 1 ? 's' : ''} ${ids.join(', ')} show${ids.length > 1 ? '' : 's'} tables that are not the network's at two checks in a row`);
      if ((await runVote(ids, IGNORE)).passed) {
        console.log('the round starts again');
        continue;
      }
      console.log('the round goes on');
    }

    // 1. Everyone's approved pending list. The fund proposals whose vote
    // failed, held at the top of the round, are archived as soon as the
    // announcement has gone out: every peer that it reached has archived
    // them by then.
    const announced = await sendReadyAnnouncement();
    if (failedProposals) await archiveFailedProposals(failedProposals);
    const lists = await settleRoundAnswers(
      announced,
      (peers) => sendReadyAnnouncement(peers),
      'sent no approved pending list',
    );
    if (lists === RESTART) continue;
    if (lists === null) return;

    // 2. The ids every list holds, this one included, are the official list.
    let official = own;
    for (const { transactionIds } of lists) {
      official = official.filter((id) => transactionIds.includes(id));
    }
    console.log(`official list: ${official.length}`);

    // 3. Everyone writes, this validator included: the own write right
    // after the send, so it stands whatever the peers' answers bring. Every
    // send of this list carries one moment, listedAt, and the own write
    // takes it too: each validator stores it with the rows the list takes
    // out, and the tables check goes by it (src/daddy/tables-check.js).
    const listedAt = new Date().toISOString();
    const answers = await sendOfficialList(official, undefined, listedAt);
    const written = await writeApproved(official, listedAt);
    console.log(`wrote ${written.length}`);
    const receipts = await settleRoundAnswers(answers, (peers) => sendOfficialList(official, peers, listedAt), 'did not write', { secondSendFirst: true });
    if (receipts === RESTART) continue;
    if (receipts === null) return;
    for (const { id, transactionIds } of receipts) {
      console.log(`validator ${id} wrote ${transactionIds.length}`);
    }

    // 4. Finished; hand over.
    const nextLeader = await findNextCounted(env.validator.id);
    await setLeader(nextLeader);
    const declared = await sendFinalDeclaration({ transactionIds: official, nextLeader });
    for (const { id, status, noAnswer, reason } of declared) {
      console.log(noAnswer
        ? `validator ${id} gave no answer to the final declaration: ${reason}`
        : `validator ${id} answered the final declaration ${status}`);
    }
    console.log(`validator ${nextLeader} is the leader`);
    return;
  }
}

/**
 * What the leader does when the look (chain-ends.js) found chain ends that
 * differ. Nothing is written in any of the four cases. Returns RESTART when
 * the round starts again, null when it ends.
 *   othersDiffer: one ignore vote naming them, in this busy section
 *     (votes.service.js runVote, which drops a validator that passes this
 *     validator's own health check by then). Passed: the round starts
 *     again. Not passed: one more look, since a validator that caught up
 *     meanwhile is level by now; level, the round starts again; otherwise
 *     the round ends.
 *   leaderBehind: this validator stops counting itself and joins again
 *     (join.service.js), as its self-check would after two findings. The
 *     join loop catches it up and, while the others still name it leader,
 *     has it lead at once.
 *   leaderApart: the lead goes to the next counted validator, by the final
 *     declaration an empty round sends. That leader's look finds this
 *     validator differing, and its vote takes it out.
 *   noMajority: a line. The self-checks of the validators that are behind
 *     bring them level; where the chains really differ, a person decides.
 */
async function settleChainEnds(look) {
  if (look.finding === OTHERS_DIFFER) {
    const vote = await runVote(look.ids, IGNORE);
    if (!vote.passed && (await lookAtChainEnds()).finding !== LEVEL) {
      console.log('nothing is written: the chain ends still differ');
      return null;
    }
    console.log('the round starts again');
    return RESTART;
  }
  if (look.finding === LEADER_BEHIND) {
    console.log(`behind the network (position ${look.own.position}, the network's ${look.network.position}); joining again`);
    setCounted(false);
    startJoinLoop();
    return null;
  }
  if (look.finding === LEADER_APART) {
    const nextLeader = await findNextCounted(env.validator.id);
    await setLeader(nextLeader);
    const declared = await sendFinalDeclaration({ transactionIds: [], nextLeader });
    for (const { id, status, noAnswer, reason } of declared) {
      console.log(noAnswer
        ? `validator ${id} gave no answer to the final declaration: ${reason}`
        : `validator ${id} answered the final declaration ${status}`);
    }
    console.log(`own chain end is not the network's: nothing is written, validator ${nextLeader} is the leader`);
    return null;
  }
  console.log('nothing is written: no chain end is held by more than half of the counted validators');
  return null;
}

/**
 * The answers of a round's step, settled. First every answer that carries
 * a reason, no answer or a refusal, is logged: `validator N <what>:
 * <reason>`. With `secondSendFirst` (the write step) the step's call then
 * goes once more to those peers, through `resend(peers)`, after the line
 * `the call goes once more to validator N`, and their second answers take
 * the place of the first. The peers that then still gave no answer, and
 * the peers that refused, are voted on (votes.service.js runVote, an
 * ignore vote, in this busy section; the vote drops a peer that passes
 * this validator's health check): a passed vote answers RESTART. After a
 * failed one the step's call goes once more to the peers that gave no
 * answer, through `resend(peers)`, and no answer again, logged, answers
 * null. Then a refusal among the answers, logged `validator N <what>:
 * <reason>`, answers null. Otherwise the answers, the later ones in place
 * of the earlier, in id order.
 */
async function settleRoundAnswers(answers, resend, what, { secondSendFirst = false } = {}) {
  let settled = answers;
  for (const { id, reason } of settled) {
    if (reason) console.log(`validator ${id} ${what}: ${reason}`);
  }

  // The write step: the call goes once more before any vote.
  if (secondSendFirst) {
    const failed = settled.filter((answer) => answer.reason).map((answer) => answer.id);
    if (failed.length > 0) {
      console.log(`the call goes once more to validator${failed.length > 1 ? 's' : ''} ${failed.join(', ')}`);
      const peers = (await findCountedPeers(env.validator.id)).filter((peer) => failed.includes(peer.id));
      const again = await resend(peers);
      settled = settled.filter((answer) => !failed.includes(answer.id)).concat(again).sort((a, b) => a.id - b.id);
    }
  }

  const silent = settled.filter((answer) => answer.noAnswer).map((answer) => answer.id);
  const refusing = settled.filter((answer) => answer.reason && !answer.noAnswer).map((answer) => answer.id);
  if (silent.length > 0 || refusing.length > 0) {
    const vote = await runVote([...silent, ...refusing], IGNORE);
    if (vote.passed) {
      console.log('the round starts again');
      return RESTART;
    }
  }
  if (silent.length > 0) {
    const peers = (await findCountedPeers(env.validator.id)).filter((peer) => silent.includes(peer.id));
    const again = await resend(peers);
    for (const answer of again) {
      if (answer.noAnswer) {
        console.log(`validator ${answer.id} gave no answer twice; the round ends`);
        return null;
      }
    }
    settled = settled.filter((answer) => !silent.includes(answer.id)).concat(again).sort((a, b) => a.id - b.id);
  }
  for (const { id, reason } of settled) {
    if (reason) {
      console.log(`validator ${id} ${what}: ${reason}`);
      return null;
    }
  }
  return settled;
}

/**
 * Handles the leader's ready announcement. Checks it as a leader call
 * (checkLeaderCall) and answers with this validator's approved pending
 * list (findReadyIds, due locked transactions included), in id order.
 * Returns { ok: true, receipt } or { ok: false, reason }.
 */
export async function receiveReadyAnnouncement(body) {
  const checked = await checkLeaderCall(body, READY_ANNOUNCEMENT);
  if (!checked.ok) return checked;

  return {
    ok: true,
    receipt: buildListReceipt(APPROVED_PENDING_LIST, {
      transactionIds: await findReadyIds(),
      validatorTo: checked.payload.leader,
    }),
  };
}

/**
 * Handles the leader's official list. Checks it as a leader call, writes
 * what this validator holds of the list (accounts.service.js writeApproved,
 * which also deletes those pending and locked rows) and answers with the ids
 * written.
 * Returns { ok: true, written, receipt } or { ok: false, reason }.
 */
export async function receiveOfficialList(body) {
  const checked = await checkLeaderCall(body, OFFICIAL_LIST);
  if (!checked.ok) return checked;

  const written = await writeApproved(checked.payload.transactionIds, checked.payload.sentAt);
  return {
    ok: true,
    written,
    receipt: buildListReceipt(TRANSACTIONS_WRITTEN, {
      transactionIds: written,
      validatorTo: checked.payload.leader,
    }),
  };
}

/**
 * Handles the leader's final declaration. Checks it as a leader call and
 * that nextLeader is a counted validator, then moves is_leader to nextLeader
 * in this validator's own registry. Nothing to answer with; the handler
 * answers 200. Returns { ok: true, nextLeader } or { ok: false, reason }.
 */
export async function receiveFinalDeclaration(body) {
  const checked = await checkLeaderCall(body, FINAL_DECLARATION);
  if (!checked.ok) return checked;

  const { nextLeader } = checked.payload;
  if (!(await findCountedValidator(nextLeader))) {
    return { ok: false, reason: `nextLeader ${nextLeader} is not a counted validator` };
  }
  await setLeader(nextLeader);
  return { ok: true, nextLeader };
}

/**
 * The checks every leader call gets, in order: the shape for `type`; `leader`
 * is a counted validator (findCountedSender), and the leader, per this
 * validator's own registry; the signature verifies against that row's key.
 * Returns { ok: true, payload } or { ok: false, reason }.
 */
async function checkLeaderCall(body, type) {
  const problem = checkLeaderCallShape(body, type);
  if (problem) return { ok: false, reason: problem };

  const { payload, signature } = body;
  const sender = await findCountedSender(payload.leader, 'leader');
  if (sender.reason) return { ok: false, reason: sender.reason };
  if (!(await findIsLeader(payload.leader))) {
    return { ok: false, reason: `validator ${payload.leader} is not the leader` };
  }
  const badSignature = verifyPayloadSignature(payload, signature, sender.validator);
  if (badSignature) return { ok: false, reason: badSignature };

  return { ok: true, payload };
}

/** Returns a description of the first structural problem with a leader call of `type`, or null. */
function checkLeaderCallShape(body, type) {
  if (!isObject(body)) return 'body must be a JSON object';
  if (!isObject(body.payload)) return 'payload must be an object';
  if (!isObject(body.signature)) return 'signature must be an object';

  const { payload, signature } = body;
  if (payload.type !== type) return `payload.type must be "${type}"`;
  if (!Number.isInteger(payload.leader) || payload.leader < 1) {
    return 'payload.leader must be a positive integer';
  }
  if (typeof payload.sentAt !== 'string') return 'payload.sentAt must be a string';
  if (type !== READY_ANNOUNCEMENT) {
    if (!Array.isArray(payload.transactionIds) || !payload.transactionIds.every((id) => decodeDigest(id))) {
      return 'payload.transactionIds must be an array of SHA-256 digests';
    }
  }
  if (type === FINAL_DECLARATION && (!Number.isInteger(payload.nextLeader) || payload.nextLeader < 1)) {
    return 'payload.nextLeader must be a positive integer';
  }
  if (typeof signature.key !== 'string') return 'signature.key must be a string';
  return null;
}
