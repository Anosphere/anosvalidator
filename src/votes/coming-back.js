import { env } from '../config/env.js';
import { isObject } from '../util/is-object.js';
import { SAYS_NO, TABLES_DIFFER, TOOK_ITSELF_OUT } from './votes.messages.js';
import { findPassedIgnoreVotes } from './votes.queries.js';

/**
 * Coming back once: what a leader looks at before it takes back a
 * validator that the others voted out (src/validators/join.service.js
 * receiveJoinRequest).
 *
 * A validator that is voted out because it says no to a transaction or a
 * follow-up, or because its tables are off, may come back, and coming
 * back gives it the leader's waiting rows. One that is voted out for one
 * of those reasons a second time within IGNORED_SECONDS has shown that
 * coming back does not mend it. It is not taken back until IGNORED_SECONDS
 * after that second vote. Then the count starts anew.
 *
 * The leader goes by its own table. Every validator that was counted when
 * a vote passed wrote it to ignore_votes, with the request and every
 * voter's receipt (votes.service.js applyProof), and a receipt holds the
 * voter's reason for each named validator. A vote counts for a validator
 * when one of those reasons says that it said no, that its tables are off
 * at two checks in a row, or that it took itself out for its tables
 * (votes.messages.js SAYS_NO, TABLES_DIFFER, TOOK_ITSELF_OUT). A vote on a
 * validator that gave no answer, that stood at another chain end, that
 * did not count itself for another reason or that showed a lower break
 * version does not count: such a validator is taken back every time.
 */

/** Whether a stored vote's `record` holds, in one voter's receipt, a reason for validator `id` that counts. */
function countsFor(record, id) {
  if (!isObject(record) || !Array.isArray(record.receipts)) return false;
  return record.receipts.some((receipt) => {
    const reason = receipt?.payload?.results?.[id];
    return typeof reason === 'string'
      && (reason.startsWith(SAYS_NO) || reason.startsWith(TABLES_DIFFER) || reason.startsWith(TOOK_ITSELF_OUT));
  });
}

/**
 * Whether validator `id` is to stay out at `nowMs`, by this validator's
 * own ignore_votes. Null when it may be taken back. Otherwise { until,
 * reason }: the two newest votes that count for it lie at most
 * IGNORED_SECONDS apart, and the newer one is younger than that. `until`
 * is IGNORED_SECONDS after the newer one, as ISO 8601.
 */
export async function findIgnoredUntil(id, nowMs = Date.now()) {
  const span = env.network.ignoredSeconds * 1000;
  const votes = (await findPassedIgnoreVotes(id, new Date(nowMs - 2 * span))).filter(({ record }) => countsFor(record, id));
  if (votes.length < 2) return null;
  const [newer, older] = votes;
  if (newer.at - older.at > span || nowMs >= newer.at + span) return null;
  const at = (ms) => new Date(ms).toISOString();
  return {
    until: at(newer.at + span),
    reason: `voted out at ${at(older.at)} and again at ${at(newer.at)}, for saying no or for its tables`,
  };
}
