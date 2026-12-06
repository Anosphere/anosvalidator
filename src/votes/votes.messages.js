import { env } from '../config/env.js';
import { canonicalHash } from '../crypto/canonical.js';
import { decodeDigest, digestMatches } from '../crypto/hash.js';
import { findTailRow } from '../garlic-chain/garlic-chain.queries.js';
import { isObject } from '../util/is-object.js';
import { tablesOffTwice } from '../daddy/tables-check.js';
import { BREAK_VERSION, askedBreakVersion, breakVersionOf } from '../validators/break-version.js';
import { isCounted } from '../validators/join.service.js';
import { getHealth, postToValidators } from '../validators/validators.client.js';
import { postToPeers } from '../validators/validators.messages.js';
import {
  findActiveValidator,
  findCountedPeers,
  findCounts,
  findIgnoredIds,
  findLeaderId,
  findNextCounted,
  findNextCountedExcept,
} from '../validators/validators.queries.js';
import { signPayload, verifyPayloadSignature } from '../validators/validators.signing.js';
import { wasContested } from './double-spend.js';

/**
 * The three messages of the votes (docs/schemas.md section 19.2): how each
 * is built and signed, sent and checked. The receiving side is
 * votes.service.js. Kept apart from the service, like
 * validators.messages.js, so the originators (accounts, transfer, fund and
 * attachments) can report and wait without importing the service. The
 * health check of a validator (checkReachable) is here for the same
 * reason: the originators use it on a peer that refused, the service in a
 * vote.
 *
 * A report and a vote request may carry one member more, `refused`: the
 * transaction or the follow-up that the named validators said no to while
 * they passed the health check (settleNoAnswers, refusal.js). It is
 * { transactionId } for a transaction and { transactionId, attachmentId }
 * for a follow-up, the ids as hex (checkRefused).
 *
 * Every message is { payload, signature }, the payload signed as its RFC
 * 8785 canonical bytes by the sender's P-256 key (validators.signing.js).
 */

/** payload.type of the vote request: the call. */
export const IGNORE_VOTE = 'ignoreVote';

/** payload.type of a vote: the answer to that call. */
export const IGNORE_VOTED = 'ignoreVoted';

/** payload.type of the proof of a passed vote. */
export const PROOF_OF_IGNORE_VOTE = 'proofOfIgnoreVote';

/** payload.type of the accepted receipt: the answer to a proof. */
export const IGNORE_VOTE_ACCEPTED = 'ignoreVoteAccepted';

/** payload.type of a report: that a validator gave no answer or, with `refused`, that it said no to a transaction or a follow-up. */
export const NO_ANSWER_REPORT = 'noAnswerReport';

/** The two directions of a vote. */
export const IGNORE = 'ignore';
export const INCLUDE = 'include';
export const ACTIONS = Object.freeze([IGNORE, INCLUDE]);

/** The two ways a voter answers. */
export const YES = 'yes';
export const NO = 'no';

/**
 * How three of a voter's reasons for a named validator begin: it says no
 * to a transaction or a follow-up (refusal.js), its tables are off at two
 * checks in a row, or it took itself out for its tables (checkReachable).
 * A passed vote whose stored results hold one of them is the kind that
 * coming-back.js counts.
 */
export const SAYS_NO = 'says no to';
export const TABLES_DIFFER = 'tables differ at the checks of';
export const TOOK_ITSELF_OUT = 'took itself out for its tables';

/** The vote's id: the SHA-256 of the canonical payload without voteId, as a Buffer. */
export function voteIdOf(payload) {
  const { voteId, ...rest } = payload;
  return canonicalHash(rest);
}

/**
 * Builds and signs a vote request, from this validator as the starter.
 *
 *   payload: {
 *     type:         'ignoreVote'
 *     action:       'ignore' | 'include'
 *     validatorIds: [ id, ... ]   distinct, ascending
 *     refused:      { transactionId, attachmentId? }   only in an ignore vote
 *                   for a refusal: what the named said no to
 *     voteId:       hex, the SHA-256 of the canonical payload without voteId
 *     startedBy:    this validator's id
 *     sentAt:       ISO 8601 timestamp
 *   }
 *   signature: { key }
 */
export function buildIgnoreVoteRequest({ action, validatorIds, refused }) {
  const unsigned = {
    type: IGNORE_VOTE,
    action,
    validatorIds: [...new Set(validatorIds)].sort((a, b) => a - b),
    ...(refused && { refused }),
    startedBy: env.validator.id,
    sentAt: new Date().toISOString(),
  };
  const payload = { ...unsigned, voteId: canonicalHash(unsigned).toString('hex') };
  return { payload, signature: signPayload(payload) };
}

/**
 * Sends `request` (buildIgnoreVoteRequest) to `voters` at POST /ignore-vote
 * and checks each answer as a vote receipt (checkIgnoreVotedReceipt).
 * Resolves with one { id, vote, results, receipt } or { id, reason,
 * noAnswer? } per voter, in order. The call waits twice
 * VALIDATOR_CALL_TIMEOUT_SECONDS: a voter's own check of a silent
 * validator takes one timeout before the voter can answer. A request that
 * carries `refused` waits three times: such a voter may also ask the
 * validator for its approval itself (refusal.js), which takes one timeout
 * more when no answer comes.
 */
export async function sendIgnoreVote(request, voters) {
  const timeouts = request.payload.refused ? 3 : 2;
  const answers = await postToPeers(voters, '/ignore-vote', request, { timeoutSeconds: env.network.callTimeoutSeconds * timeouts });
  const voteId = decodeDigest(request.payload.voteId);
  return answers.map((answer, i) => {
    const checked = checkAnswer(answer, (receipt) => checkIgnoreVotedReceipt(receipt, { from: voters[i], to: env.validator.id, voteId }));
    return checked.reason
      ? { id: voters[i].id, reason: checked.reason, ...(checked.noAnswer && { noAnswer: true }) }
      : { id: voters[i].id, vote: checked.receipt.payload.vote, results: checked.receipt.payload.results, receipt: checked.receipt };
  });
}

/**
 * Builds and signs the vote a voter answers a request with.
 *
 *   payload: {
 *     type:          'ignoreVoted'
 *     voteId:        as in the request
 *     vote:          'yes' | 'no'
 *     results:       { '<id>': 'ok' | '<reason>', ... }   one per named validator
 *     validatorFrom: this validator's id
 *     validatorTo:   the starter's id
 *     sentAt:        ISO 8601 timestamp
 *   }
 *   signature: { key }
 */
export function buildIgnoreVoted({ voteId, vote, results, validatorTo }) {
  const payload = {
    type: IGNORE_VOTED,
    voteId,
    vote,
    results,
    validatorFrom: env.validator.id,
    validatorTo,
    sentAt: new Date().toISOString(),
  };
  return { payload, signature: signPayload(payload) };
}

/**
 * Checks a vote receipt wherever one turns up: as the answer to a request,
 * or inside a proof. `from` is the registry row it must come from, `to` the
 * id it must be addressed to, `voteId` the vote, as 32 raw bytes. In order:
 * the shape; the signature against `from`'s key; validatorFrom and
 * validatorTo; voteId. Returns null when it all holds, else a reason.
 */
export function checkIgnoreVotedReceipt(receipt, { from, to, voteId }) {
  const problem = checkIgnoreVotedShape(receipt);
  if (problem) return problem;

  const { payload, signature } = receipt;
  const badSignature = verifyPayloadSignature(payload, signature, from);
  if (badSignature) return badSignature;
  if (payload.validatorFrom !== from.id) return `payload.validatorFrom is ${payload.validatorFrom}, expected ${from.id}`;
  if (payload.validatorTo !== to) return `payload.validatorTo is ${payload.validatorTo}, expected ${to}`;
  if (!digestMatches(payload.voteId, voteId)) return 'payload.voteId is not the vote being answered';
  return null;
}

/** Returns a description of the first structural problem with a vote receipt, or null. */
export function checkIgnoreVotedShape(receipt) {
  if (!isObject(receipt)) return 'receipt must be a JSON object';
  if (!isObject(receipt.payload)) return 'payload must be an object';
  if (!isObject(receipt.signature)) return 'signature must be an object';

  const { payload, signature } = receipt;
  if (payload.type !== IGNORE_VOTED) return `payload.type must be "${IGNORE_VOTED}"`;
  if (typeof payload.voteId !== 'string') return 'payload.voteId must be a string';
  if (payload.vote !== YES && payload.vote !== NO) return `payload.vote must be "${YES}" or "${NO}"`;
  if (!isObject(payload.results)) return 'payload.results must be an object';
  if (!Number.isInteger(payload.validatorFrom)) return 'payload.validatorFrom must be an integer';
  if (!Number.isInteger(payload.validatorTo)) return 'payload.validatorTo must be an integer';
  if (typeof payload.sentAt !== 'string') return 'payload.sentAt must be a string';
  if (typeof signature.key !== 'string') return 'signature.key must be a string';
  return null;
}

/**
 * Builds and signs the proof of a passed vote.
 *
 *   payload: {
 *     type:      'proofOfIgnoreVote'
 *     voteId
 *     request:   { payload, signature }   the request as sent
 *     receipts:  [ { payload, signature }, ... ]   every yes receipt, by validator id
 *     startedBy: this validator's id
 *     sentAt:    ISO 8601 timestamp
 *   }
 *   signature: { key }
 */
export function buildProofOfIgnoreVote({ voteId, request, receipts }) {
  const payload = {
    type: PROOF_OF_IGNORE_VOTE,
    voteId,
    request,
    receipts,
    startedBy: env.validator.id,
    sentAt: new Date().toISOString(),
  };
  return { payload, signature: signPayload(payload) };
}

/**
 * Sends `proof` to `targets` at POST /proof-of-ignore-vote and checks each
 * answer as an accepted receipt. Resolves with one { id, accepted: true,
 * receipt } or { id, accepted: false, reason, noAnswer? } per target.
 */
export async function sendProofOfIgnoreVote(proof, targets) {
  const answers = await postToPeers(targets, '/proof-of-ignore-vote', proof);
  const voteId = decodeDigest(proof.payload.voteId);
  return answers.map((answer, i) => {
    const checked = checkAnswer(answer, (receipt) => checkIgnoreVoteAcceptedReceipt(receipt, { from: targets[i], to: env.validator.id, voteId }));
    return checked.reason
      ? { id: targets[i].id, accepted: false, reason: checked.reason, ...(checked.noAnswer && { noAnswer: true }) }
      : { id: targets[i].id, accepted: true, receipt: checked.receipt };
  });
}

/**
 * Builds and signs the accepted receipt a validator answers a proof with.
 *
 *   payload: {
 *     type:          'ignoreVoteAccepted'
 *     voteId
 *     validatorFrom: this validator's id
 *     validatorTo:   the starter's id
 *     sentAt:        ISO 8601 timestamp
 *   }
 *   signature: { key }
 */
export function buildIgnoreVoteAccepted({ voteId, validatorTo }) {
  const payload = {
    type: IGNORE_VOTE_ACCEPTED,
    voteId,
    validatorFrom: env.validator.id,
    validatorTo,
    sentAt: new Date().toISOString(),
  };
  return { payload, signature: signPayload(payload) };
}

/** Checks an accepted receipt: the shape, the signature, from, to, voteId. Null when it all holds, else a reason. */
export function checkIgnoreVoteAcceptedReceipt(receipt, { from, to, voteId }) {
  if (!isObject(receipt)) return 'receipt must be a JSON object';
  if (!isObject(receipt.payload)) return 'payload must be an object';
  if (!isObject(receipt.signature)) return 'signature must be an object';

  const { payload, signature } = receipt;
  if (payload.type !== IGNORE_VOTE_ACCEPTED) return `payload.type must be "${IGNORE_VOTE_ACCEPTED}"`;
  if (typeof payload.voteId !== 'string') return 'payload.voteId must be a string';
  if (!Number.isInteger(payload.validatorFrom)) return 'payload.validatorFrom must be an integer';
  if (!Number.isInteger(payload.validatorTo)) return 'payload.validatorTo must be an integer';
  if (typeof payload.sentAt !== 'string') return 'payload.sentAt must be a string';
  if (typeof signature.key !== 'string') return 'signature.key must be a string';

  const badSignature = verifyPayloadSignature(payload, signature, from);
  if (badSignature) return badSignature;
  if (payload.validatorFrom !== from.id) return `payload.validatorFrom is ${payload.validatorFrom}, expected ${from.id}`;
  if (payload.validatorTo !== to) return `payload.validatorTo is ${payload.validatorTo}, expected ${to}`;
  if (!digestMatches(payload.voteId, voteId)) return 'payload.voteId is not the vote being accepted';
  return null;
}

/**
 * Which validator starts the ignore vote on a list that holds the leader:
 * `leaderId` is this validator's leader and `namedIds` the list, the
 * leader among it. A report that names the leader goes to that validator
 * (sendNoAnswerReport), it alone acts on such a report, and a voter
 * accepts it alone as the starter of such a vote (votes.service.js
 * handleReport and checkRequest).
 *
 *   before this validator asks its own   the next counted validator after
 *   break version of the others          the leader in the ring
 *   (validators/break-version.js)        (validators.queries.js
 *                                        findNextCounted), whether the
 *                                        list names it or not, as on the
 *                                        code of before;
 *   from then on                         the first counted validator after
 *                                        the leader that the list does not
 *                                        name (findNextCountedExcept).
 *
 * A validator whose server is down, or that has taken itself out, stays
 * counted until the proof of a vote. So when the leader and the validator
 * after it are both out, the first rule gives a validator that cannot
 * start the vote, and nobody else may start it. The second rule passes
 * over every validator that the list names. Null when no such validator
 * is counted.
 */
export async function findStarterAfterLeader(leaderId, namedIds) {
  return askedBreakVersion() === BREAK_VERSION
    ? findNextCountedExcept(leaderId, namedIds)
    : findNextCounted(leaderId);
}

/**
 * Sends a report that `validatorIds` gave no answer: to the leader per
 * this validator's own table, or, when the leader gives no answer to the
 * report, to the next counted validator in the ring after the leader
 * (validators.queries.js findNextCounted). A report whose ids hold the
 * leader goes to the validator that starts the vote on a leader
 * (findStarterAfterLeader). Logs where it went and what came back;
 * resolves with nothing.
 *
 * The passing over, once this validator asks its own break version of the
 * others (validators/break-version.js). The validator that a report naming
 * the leader was sent to may give no answer, or answer with a server
 * error, a status from 500 up: its doorman's 502 or 504 for a worker that
 * is down, or its own 503 while it does not count itself. Such a validator
 * cannot start the vote either. This validator names it in the report as
 * well, signs the report anew and sends it to the validator that the rule
 * then gives, with one line each time. A 200 ends that, and so does a
 * status from 400 to 499, which says that the report itself is wrong. It
 * also ends when no counted validator is left that the report does not
 * name, and when the report went to this validator itself: a validator
 * does not name itself. A report that does not name the leader is not
 * passed on in this way.
 *
 * With `refused` the same report says another thing: the validators
 * answered, pass this validator's health check and said no to that
 * transaction or follow-up (settleNoAnswers). It goes the same way.
 *
 *   payload: {
 *     type:         'noAnswerReport'
 *     validatorIds: [ id, ... ]   distinct, ascending
 *     refused:      { transactionId, attachmentId? }   only in a report of a refusal
 *     reporter:     this validator's id
 *     sentAt:       ISO 8601 timestamp
 *   }
 *   signature: { key }
 */
export async function sendNoAnswerReport(validatorIds, refused) {
  let ids = [...new Set(validatorIds)].sort((a, b) => a - b);
  let { report, named } = signedReport(ids, refused);
  const outcomeOf = (answer) => (answer.noAnswer ? `no answer: ${answer.reason}` : `answered ${answer.status}`);

  const leaderId = await findLeaderId();
  if (leaderId === null) {
    console.log(`${named}: no leader known`);
    return;
  }
  let target = ids.includes(leaderId) ? await findStarterAfterLeader(leaderId, ids) : leaderId;
  let answer = await postReport(report, target);
  if (answer.noAnswer && target === leaderId) {
    target = await findNextCounted(leaderId);
    answer = await postReport(report, target);
  }

  // The passing over: the validator that a report naming the leader went
  // to gave no answer or answered with a server error. It is named as
  // well, and the report goes to the validator that the rule then gives.
  while (
    askedBreakVersion() === BREAK_VERSION
    && ids.includes(leaderId)
    && target !== null
    && target !== env.validator.id
    && (answer.noAnswer || answer.status >= 500)
  ) {
    console.log(`${named} sent to validator ${target}: ${outcomeOf(answer)}; validator ${target} is named as well`);
    ids = [...ids, target].sort((a, b) => a - b);
    ({ report, named } = signedReport(ids, refused));
    target = await findStarterAfterLeader(leaderId, ids);
    answer = await postReport(report, target);
  }
  console.log(`${named} sent to validator ${target}: ${outcomeOf(answer)}`);
}

/**
 * A report that names `ids`, distinct and ascending, signed by this
 * validator, with `refused` when there is one, and how a log line names
 * it: { report, named }.
 */
function signedReport(ids, refused) {
  const payload = {
    type: NO_ANSWER_REPORT,
    validatorIds: ids,
    ...(refused && { refused }),
    reporter: env.validator.id,
    sentAt: new Date().toISOString(),
  };
  const named = refused
    ? `report that validator${plural(ids)} ${ids.join(', ')} said no to ${describeRefused(refused)}`
    : `no answer report for validator${plural(ids)} ${ids.join(', ')}`;
  return { report: { payload, signature: signPayload(payload) }, named };
}

/** How a log line and a vote's result name what `refused` holds: the transaction, or the follow-up with its transaction, by their ids. */
export function describeRefused(refused) {
  return refused.attachmentId === undefined
    ? `transaction ${refused.transactionId}`
    : `follow-up ${refused.attachmentId} of transaction ${refused.transactionId}`;
}

async function postReport(report, target) {
  const row = target === null ? null : await findActiveValidator(target);
  if (!row) return { noAnswer: true, reason: `validator ${target} is not an active validator` };
  const [answer] = await postToValidators([row], '/no-answer-report', report);
  return answer;
}

/**
 * This validator's own check of another validator (a registry row): its
 * health within the timeout (validators.client.js getHealth), reachable
 * when it answered 200 with chain.position, chain.recordHash and leader
 * equal to this validator's own, with a break version that is not lower
 * than the one this validator asks for, and with tables that are not off
 * at two checks in a row. Returns { reachable: true }
 * or { reachable: false, reason }. The voters and the starter of a vote
 * use it (votes.service.js), and an originator on a peer that refused
 * (settleNoAnswers).
 *
 * `mustCount` adds one question: does the validator count itself
 * (`counted` in its health)? One that does not answers 503 to everything
 * and would pass the check above. It is passed as true where the question
 * is whether to ignore a validator: by the starter of an ignore vote
 * (runVote), by a voter in an ignore vote (receiveIgnoreVote) and by an
 * originator on a peer that refused (checkRefusers). An include vote
 * leaves it false: a joiner does not count itself yet while the others
 * vote on it. The reason is `does not count itself`, or `took itself out
 * for its tables` when the page says so with `tookItselfOut`
 * (src/validators/self-check.js). The vote is the same for both, and
 * its stored results then say which it was (coming-back.js).
 *
 * The break version is asked after those, in every use
 * (src/validators/break-version.js). A page that shows a lower number than
 * this validator asks for is not reachable, and a page that shows none
 * counts as 0: the reason is `shows break version N, own M`, and `up:
 * true` stands beside it. Asked after the others, that mark says that the
 * validator is up: it answers, stands at this validator's chain end, names
 * its leader and counts itself. An ignore vote that names such a
 * validator has the higher floor (votes.service.js). In an include vote
 * the question keeps a validator on a lower break version out until it has
 * pulled. A leader asks it of a joiner's page before it holds anything,
 * and refuses such a joiner with no vote (join.service.js
 * lowerBreakVersionOf); the vote's own question is left for a page that
 * the leader could not read.
 *
 * The tables are asked last, once this validator asks its own break
 * version of the others (src/daddy/tables-check.js tablesOffTwice). A
 * page that shows, at each of this validator's own last two tables
 * checks, a hash that is not this validator's own is not reachable: the
 * reason is `tables differ at the checks of A and B`, and `up: true`
 * stands beside it, since such a validator is up too. A validator that
 * does not stand for two checks in a row itself does not ask. One that
 * does not count itself shows no hashes, so the question keeps no joiner
 * out.
 */
export async function checkReachable(validator, { mustCount = false } = {}) {
  const answer = await getHealth(validator);
  if (answer.noAnswer) return { reachable: false, reason: `no answer: ${answer.reason}` };
  if (answer.status !== 200) return { reachable: false, reason: `health answered ${answer.status}` };
  const { body } = answer;
  if (!isObject(body) || !isObject(body.chain)) return { reachable: false, reason: 'health carries no chain' };

  const own = (await findTailRow()) ?? { position: 0, recordHash: null };
  if (body.chain.position !== own.position || body.chain.recordHash !== own.recordHash) {
    return { reachable: false, reason: `tail at position ${body.chain.position}, own ${own.position}` };
  }
  const leaderId = await findLeaderId();
  if (body.leader !== leaderId) return { reachable: false, reason: `names leader ${body.leader}, own ${leaderId}` };
  if (mustCount && body.counted !== true) {
    return { reachable: false, reason: body.tookItselfOut === true ? TOOK_ITSELF_OUT : 'does not count itself' };
  }
  const asked = askedBreakVersion();
  const shown = breakVersionOf(body);
  if (shown < asked) return { reachable: false, reason: `shows break version ${shown}, own ${asked}`, up: true };
  if (asked === BREAK_VERSION) {
    const off = tablesOffTwice(body.tables);
    if (off !== null) return { reachable: false, reason: `${TABLES_DIFFER} ${off[0]} and ${off[1]}`, up: true };
  }
  return { reachable: true };
}

/**
 * What an originator does with approvals that got no answer or a refusal
 * (docs/schemas.md sections 19.1 and 29): `approvals` are the per-validator
 * results of an approval send (validators.messages.js). A validator that
 * refused is checked by this validator itself (checkRefusers). The
 * validators that gave no answer, and the ones that refused and fail the
 * check, are reported. The ones that refused and pass the check are
 * reported in a second report, which carries `refused`, unless the double
 * spend test or the floor speaks against it (findUnexplainedRefusers); a
 * refusal that is not reported stays a refusal, and nothing more happens
 * for it. Then the own table is polled once a second,
 * for at most NO_ANSWER_WAIT_SECONDS, until every reported one is ignored;
 * then the approval goes once more, through `resend(peers)`, to the ones
 * still counted. Resolves with the approvals to go on with: the first
 * answers without the reported validators, plus the second answers, in id
 * order. A second no answer is logged (`validator N gave no answer twice`)
 * and stays an entry with approved: false, so the caller treats it as a
 * refusal, as it does a second refusal; a validator ignored meanwhile drops
 * out of the list.
 *
 * `about` says what the approvals are for: { refused, contested }.
 * `refused` is what the second report and its vote carry, { transactionId }
 * for a transaction and { transactionId, attachmentId } for a follow-up,
 * the ids as hex. `contested` is the id that the double spend test looks
 * up, as 32 raw bytes: the account under which the transaction waits, or
 * for a follow-up the transaction that it attaches to (double-spend.js).
 */
export async function settleNoAnswers(approvals, resend, about) {
  const silent = approvals.filter((approval) => approval.noAnswer).map((approval) => approval.id);
  const { failing, passing } = await checkRefusers(approvals);
  const unanswering = [...silent, ...failing];
  const unexplained = await findUnexplainedRefusers(passing, about);
  const reported = [...unanswering, ...unexplained];
  if (reported.length === 0) return approvals;

  if (unanswering.length > 0) await sendNoAnswerReport(unanswering);
  if (unexplained.length > 0) await sendNoAnswerReport(unexplained, about.refused);
  const deadline = Date.now() + env.network.noAnswerWaitSeconds * 1000;
  let ignored = await findIgnoredIds();
  while (!reported.every((id) => ignored.includes(id)) && Date.now() < deadline) {
    await sleep(1000);
    ignored = await findIgnoredIds();
  }

  const peers = (await findCountedPeers(env.validator.id)).filter((peer) => reported.includes(peer.id));
  const again = peers.length === 0 ? [] : await resend(peers);
  for (const answer of again) {
    if (answer.noAnswer) console.log(`validator ${answer.id} gave no answer twice`);
  }
  return approvals
    .filter((approval) => !reported.includes(approval.id))
    .concat(again)
    .sort((a, b) => a.id - b.id);
}

/**
 * This validator's own health check (checkReachable) of every validator
 * among `approvals` that refused: { failing, passing }, two lists of ids.
 * One that fails the check is logged with the check's reason. A validator
 * that no longer counts itself (join.service.js: its peers have just
 * answered that it is ignored) lists nobody in either: the leader would
 * refuse its report.
 */
async function checkRefusers(approvals) {
  const refused = approvals.filter((approval) => !approval.approved && !approval.noAnswer);
  const failing = [];
  const passing = [];
  if (refused.length === 0 || !isCounted()) return { failing, passing };
  const checks = await Promise.all(refused.map(async ({ id }) => {
    const row = await findActiveValidator(id);
    return row === null ? null : checkReachable(row, { mustCount: true });
  }));
  for (const [i, { id }] of refused.entries()) {
    if (checks[i] === null) continue;
    if (checks[i].reachable) {
      passing.push(id);
      continue;
    }
    console.log(`validator ${id} refused and fails the health check: ${checks[i].reason}`);
    failing.push(id);
  }
  return { failing, passing };
}

/**
 * Which of `passing`, the validators that said no to what `about` names
 * and pass the health check, this validator reports for it: all of them,
 * or none. None in three cases, each with a line but the first:
 *   - before this validator asks its own break version of the others
 *     (validators/break-version.js): until then a no from a validator that
 *     passes the health check is left alone, as on the code of before;
 *   - the double spend test: `about.contested` is in this validator's own
 *     list (double-spend.js). Then another transaction of the same
 *     account, or another follow-up of the same transaction, was in the
 *     way here too, and the no is taken as that;
 *   - the floor: a vote that names them could not be held, because
 *     without them fewer than IGNORE_FLOOR_UP_PERCENT of the active
 *     validators would be counted (votes.service.js). A report would only
 *     cost the wait.
 */
async function findUnexplainedRefusers(passing, about) {
  if (passing.length === 0 || askedBreakVersion() !== BREAK_VERSION) return [];
  const who = `validator${plural(passing)} ${passing.join(', ')}`;
  const what = describeRefused(about.refused);
  if (wasContested(about.contested)) {
    console.log(`${who} said no to ${what} and pass${passing.length > 1 ? '' : 'es'} the health check: a double spend, by this validator's own list; nobody is reported`);
    return [];
  }
  const { active, counted } = await findCounts();
  if ((counted - passing.length) * 100 < env.network.ignoreFloorUpPercent * active) {
    console.log(`${who} said no to ${what} and pass${passing.length > 1 ? '' : 'es'} the health check: no vote could be held (${counted} counted of ${active} active); nobody is reported`);
    return [];
  }
  return passing;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function plural(ids) {
  return ids.length > 1 ? 's' : '';
}

/**
 * One validator's answer to a vote call: { id, url, status, body } from
 * postToValidators, checked by `check` as a receipt of the expected kind.
 * Returns { receipt } when it is, else { reason } with noAnswer when the
 * validator gave none.
 */
function checkAnswer(answer, check) {
  if (answer.noAnswer) return { reason: `no answer: ${answer.reason}`, noAnswer: true };
  if (answer.status !== 200) return { reason: `answered ${answer.status}: ${answer.body}` };

  let receipt;
  try {
    receipt = JSON.parse(answer.body);
  } catch {
    return { reason: 'answer is not JSON' };
  }
  const reason = check(receipt);
  return reason ? { reason } : { receipt };
}

/** Returns a description of the first structural problem with a vote request, or null. */
export function checkIgnoreVoteShape(body) {
  if (!isObject(body)) return 'body must be a JSON object';
  if (!isObject(body.payload)) return 'payload must be an object';
  if (!isObject(body.signature)) return 'signature must be an object';

  const { payload, signature } = body;
  if (payload.type !== IGNORE_VOTE) return `payload.type must be "${IGNORE_VOTE}"`;
  if (!ACTIONS.includes(payload.action)) return `payload.action must be "${IGNORE}" or "${INCLUDE}"`;
  const ids = checkIdList(payload.validatorIds);
  if (ids) return `payload.validatorIds ${ids}`;
  if (typeof payload.voteId !== 'string') return 'payload.voteId must be a string';
  if (!Number.isInteger(payload.startedBy) || payload.startedBy < 1) return 'payload.startedBy must be a positive integer';
  if (typeof payload.sentAt !== 'string') return 'payload.sentAt must be a string';
  if (payload.refused !== undefined) {
    if (payload.action !== IGNORE) return `payload.refused goes with the action "${IGNORE}" alone`;
    const refused = checkRefused(payload.refused);
    if (refused) return `payload.refused ${refused}`;
  }
  if (typeof signature.key !== 'string') return 'signature.key must be a string';
  return null;
}

/** Returns a description of the first structural problem with a proof of a vote, or null. */
export function checkProofOfIgnoreVoteShape(body) {
  if (!isObject(body)) return 'body must be a JSON object';
  if (!isObject(body.payload)) return 'payload must be an object';
  if (!isObject(body.signature)) return 'signature must be an object';

  const { payload, signature } = body;
  if (payload.type !== PROOF_OF_IGNORE_VOTE) return `payload.type must be "${PROOF_OF_IGNORE_VOTE}"`;
  if (typeof payload.voteId !== 'string') return 'payload.voteId must be a string';
  if (!isObject(payload.request) || !isObject(payload.request.payload) || !isObject(payload.request.signature)) {
    return 'payload.request must be an object with an object payload and an object signature';
  }
  if (!Array.isArray(payload.receipts)) return 'payload.receipts must be an array';
  if (!Number.isInteger(payload.startedBy) || payload.startedBy < 1) return 'payload.startedBy must be a positive integer';
  if (typeof payload.sentAt !== 'string') return 'payload.sentAt must be a string';
  if (typeof signature.key !== 'string') return 'signature.key must be a string';
  return null;
}

/** Returns a description of the first structural problem with a no-answer report, or null. */
export function checkNoAnswerReportShape(body) {
  if (!isObject(body)) return 'body must be a JSON object';
  if (!isObject(body.payload)) return 'payload must be an object';
  if (!isObject(body.signature)) return 'signature must be an object';

  const { payload, signature } = body;
  if (payload.type !== NO_ANSWER_REPORT) return `payload.type must be "${NO_ANSWER_REPORT}"`;
  const ids = checkIdList(payload.validatorIds);
  if (ids) return `payload.validatorIds ${ids}`;
  if (!Number.isInteger(payload.reporter) || payload.reporter < 1) return 'payload.reporter must be a positive integer';
  if (typeof payload.sentAt !== 'string') return 'payload.sentAt must be a string';
  if (payload.refused !== undefined) {
    const refused = checkRefused(payload.refused);
    if (refused) return `payload.refused ${refused}`;
  }
  if (typeof signature.key !== 'string') return 'signature.key must be a string';
  return null;
}

/**
 * The rule that `refused` meets in a report and in a vote request: an
 * object whose transactionId is a SHA-256 digest as 64 hex characters, and
 * whose attachmentId, when it has one, is the same. Null or a reason.
 */
export function checkRefused(refused) {
  if (!isObject(refused)) return 'must be an object';
  if (!isHexDigest(refused.transactionId)) return 'must hold transactionId, a SHA-256 digest as hex';
  if (refused.attachmentId !== undefined && !isHexDigest(refused.attachmentId)) {
    return 'must hold attachmentId as a SHA-256 digest as hex, or none';
  }
  return null;
}

function isHexDigest(value) {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
}

/** The rule every list of validator ids meets: a non-empty array of positive integers, distinct, ascending. Null or a reason. */
export function checkIdList(ids) {
  if (!Array.isArray(ids) || ids.length === 0) return 'must be a non-empty array';
  for (const [i, id] of ids.entries()) {
    if (!Number.isInteger(id) || id < 1) return 'must hold positive integers';
    if (i > 0 && id <= ids[i - 1]) return 'must be distinct and ascending';
  }
  return null;
}
