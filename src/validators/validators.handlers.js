import {
  receiveAttachmentApproval,
  receiveProofOfAttachmentAcceptance,
} from '../attachments/attachments.service.js';
import { receiveTablesRows } from '../daddy/tables-catch-up.js';
import { receiveHeldRows, receiveJoinRequest, receiveReady } from './join.service.js';
import {
  receiveFinalDeclaration,
  receiveOfficialList,
  receiveProofOfAcceptance,
  receiveReadyAnnouncement,
  receiveTransactionApproval,
  runLeader,
} from './validators.service.js';

/**
 * Route handlers for messages from other validators. HTTP in and out only;
 * the checking lives in validators.service.js, in attachments.service.js
 * for the two attachment messages, in join.service.js for the three join
 * messages, and in daddy/tables-catch-up.js for the tables rows read (the
 * chunk read and the votes have handlers of their own).
 */

/** POST /transaction-approval. Answers with a transaction approved receipt. */
export async function transactionApproval(req, res) {
  const result = await receiveTransactionApproval(req.body);

  if (!result.ok) {
    console.log('failed:', result.reason);
    res.status(400).json({ error: result.reason });
    return;
  }

  console.log('correct');
  res.status(200).json(result.receipt);
}

/** POST /proof-of-acceptance. Answers with a transaction accepted receipt. */
export async function proofOfAcceptance(req, res) {
  const result = await receiveProofOfAcceptance(req.body);

  if (!result.ok) {
    console.log('failed:', result.reason);
    res.status(400).json({ error: result.reason });
    return;
  }

  console.log('approved:', req.body.payload.transactionId);
  res.status(200).json(result.receipt);
  runLeader().catch(err => console.log(err));
}

/** POST /attachment-approval. Answers with an attachment approved receipt. */
export async function attachmentApproval(req, res) {
  const result = await receiveAttachmentApproval(req.body);

  if (!result.ok) {
    console.log('failed:', result.reason);
    res.status(400).json({ error: result.reason });
    return;
  }

  console.log('correct');
  res.status(200).json(result.receipt);
}

/**
 * POST /proof-of-attachment-acceptance. Answers with an attachment accepted
 * receipt, then runLeader: the follow-up may have completed a transfer.
 */
export async function proofOfAttachmentAcceptance(req, res) {
  const result = await receiveProofOfAttachmentAcceptance(req.body);

  if (!result.ok) {
    console.log('failed:', result.reason);
    res.status(400).json({ error: result.reason });
    return;
  }

  console.log('approved attachment:', req.body.payload.attachmentId);
  res.status(200).json(result.receipt);
  runLeader().catch((err) => console.log(err));
}

/** POST /ready-announcement. Answers with this validator's approved pending list. */
export async function readyAnnouncement(req, res) {
  const result = await receiveReadyAnnouncement(req.body);

  if (!result.ok) {
    console.log('failed:', result.reason);
    res.status(400).json({ error: result.reason });
    return;
  }

  console.log('approved pending list sent:', result.receipt.payload.transactionIds.length);
  res.status(200).json(result.receipt);
}

/** POST /official-list. Writes, then answers with a written receipt. */
export async function officialList(req, res) {
  const result = await receiveOfficialList(req.body);

  if (!result.ok) {
    console.log('failed:', result.reason);
    res.status(400).json({ error: result.reason });
    return;
  }

  console.log('wrote:', result.written.length);
  res.status(200).json(result.receipt);
}

/**
 * POST /final-declaration. Answers 200 with no body, then runLeader: if this
 * validator is the next leader, it leads straight away.
 */
export async function finalDeclaration(req, res) {
  const result = await receiveFinalDeclaration(req.body);

  if (!result.ok) {
    console.log('failed:', result.reason);
    res.status(400).json({ error: result.reason });
    return;
  }

  console.log(`validator ${result.nextLeader} is the leader`);
  res.sendStatus(200);
  runLeader().catch((err) => console.log(err));
}

/** Sends a join service result: the signed receipt with 200, or the refusal's status and body. */
function answerJoin(res, result, line) {
  if (!result.ok) {
    console.log('failed:', result.body.error);
    res.status(result.status).json(result.body);
    return;
  }
  console.log(line(result));
  res.status(200).json(result.receipt);
}

/** POST /join-request. Answers with a join answer naming the joiner's state. */
export async function joinRequest(req, res) {
  answerJoin(res, await receiveJoinRequest(req.body), (result) => `join request from validator ${req.body.payload.validator}: ${result.state}`);
}

/** POST /held-rows. Answers with a page of one holding table. */
export async function heldRows(req, res) {
  answerJoin(res, await receiveHeldRows(req.body), (result) => `held rows of ${req.body.payload.table}: ${result.count} to validator ${req.body.payload.validator}`);
}

/** POST /ready. Answers with the ready accepted receipt; the hold is over. */
export async function ready(req, res) {
  answerJoin(res, await receiveReady(req.body), () => `validator ${req.body.payload.validator} is ready`);
}

/** POST /tables-rows. Answers with a page of one holding table as it would be at a tables check's cut. */
export async function tablesRows(req, res) {
  const result = await receiveTablesRows(req.body);

  if (!result.ok) {
    console.log('failed:', result.reason);
    res.status(400).json({ error: result.reason });
    return;
  }

  const { payload } = result.receipt;
  console.log(`tables rows of ${payload.table} for the check of ${payload.at}: ${result.count} to validator ${payload.validatorTo}`);
  res.status(200).json(result.receipt);
}
