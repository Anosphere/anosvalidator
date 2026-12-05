import { env } from '../config/env.js';
import { catchUpTables } from '../daddy/tables-catch-up.js';
import { offAtTwoChecks, tablesFinding, tablesStanding } from '../daddy/tables-check.js';
import { ownTail, sweepHealth } from '../garlic-chain/replay.service.js';
import { BREAK_VERSION, askedBreakVersion } from './break-version.js';
import { isCounted, setCounted, startJoinLoop } from './join.service.js';
import { findCountedPeers, findCounts, findLeaderId } from './validators.queries.js';
import { isBusy, runLeader } from './validators.service.js';

/**
 * The self-check (docs/schemas.md section 31).
 *
 * A validator that the others voted out is told nothing: the proof of an
 * ignore vote goes to the counted validators only. Without this check it
 * would find out only when a wallet sends a transaction through it and the
 * others refuse (join.service.js noticeIgnoredAnswers), and that
 * transaction would fail. A validator that missed a write, or the hand-over
 * of the lead, would not find out at all.
 *
 * So once a minute a counted validator reads every other validator's
 * health (src/garlic-chain/replay.service.js sweepHealth, the sweep of the
 * catch-up pass) and compares itself with what most of them say. Three
 * findings count:
 *
 *   most list it as ignored            ignored by the network
 *   most are at a higher position      behind the network (position P, the network's Q)
 *   most name another leader           names leader X, the network names Y
 *
 * One finding is logged and remembered. A check that finds one right after
 * a check that found one, of whatever kind, makes the validator stop
 * counting itself and join again (join.service.js startJoinLoop): the join
 * loop catches up, brings the waiting rows in line and has it counted
 * again, through an include vote when it was voted out, unless the leader
 * tells it to stay out (below).
 *
 * The check does nothing while the validator is not counted, nothing while
 * it holds the busy flag (a round, a vote or a join it leads), nothing
 * without a majority, and nothing when it is ahead of the others: a
 * validator that is ahead waits for a person, as before. The one thing it
 * does while the validator is not counted is the wait of a validator that
 * took itself out for its tables (below).
 *
 * The same look serves the tables check (src/daddy/tables-check.js): every
 * validator shows the hash of its seven waiting tables on its health, and a
 * counted validator whose hash is not the one that more than half show for
 * the same check writes one line. From the moment this validator asks its
 * own break version of the others (break-version.js) more follows, after
 * a check that found none of the three findings above:
 *
 *   off at its newest check      the catch up of the tables, once for a
 *                                check (src/daddy/tables-catch-up.js);
 *   off at two checks in a row   it takes itself out: it stops counting
 *                                itself and does NOT join again, so the
 *                                others vote it out, as they vote out any
 *                                validator that does not count itself.
 *
 * It takes itself out only while the validators that stay, the counted
 * ones that count themselves, are at least IGNORE_FLOOR_UP_PERCENT of the
 * active ones. It is up, so the floor for a validator that is up holds
 * for its leaving as it holds for a vote on it
 * (src/votes/votes.service.js). Below that it stays, with one line, and
 * catches up again. It decides once for a check: a check at which it
 * stayed is settled, and the next check is looked at afresh.
 *
 * A validator that took itself out waits for the vote. Once a minute it
 * reads the others' health, and when most list it as ignored it joins
 * again (join.service.js startJoinLoop), as every validator that was voted
 * out comes back: the include vote, and the leader's rows in the place of
 * its own. It does not ask before the vote: a leader answers a validator
 * that it still counts with `counted` and no vote, and the validator
 * would count itself again with the tables it had. While it waits, its
 * health page says that it took itself out (hasTakenItselfOut), so the
 * stored vote says what it was for, and a leader that it then asks counts
 * that vote (src/votes/coming-back.js): the second time within
 * IGNORED_SECONDS the leader tells it to stay out.
 *
 * The others are read first and the own tables after, and the look at the
 * others takes time: as long as the slowest health answer, up to the call
 * timeout. A round that ends meanwhile writes a link and hands the lead
 * on. So the own leader is read before the look as well, and "another
 * leader" is a finding only when the own leader stood still during the
 * look. Otherwise two healthy answers from different moments would differ,
 * and two such moments a minute apart would take a healthy validator out
 * of the count (docs/schemas.md 31.4; seen on the rig). A validator that
 * really missed a hand-over keeps its old leader, so it is still found.
 *
 * The first check runs one interval after the start, not at once: a start
 * is a join, and the join loop has just compared the same things.
 */

/** How often the check runs, in milliseconds. */
const SELF_CHECK_EVERY_MS = 60_000;

let timer = null;

/** What the check before this one found, or null when it found nothing or did not run to its end. */
let lastFinding = null;

/** The newest tables check this validator ran a catch up for (its moment as ISO 8601): one catch up a check. */
let caughtUpFor = null;

/** The newest tables check at which this validator stayed, below the floor, though it was off at two in a row: it decides once for a check. */
let stayedAt = null;

/** True from the moment this validator took itself out for its tables until it joins again. */
let tookItselfOut = false;

/**
 * Whether this validator has taken itself out for its tables and has not
 * joined again yet, as its health page shows it (`tookItselfOut`,
 * src/health/health.service.js). A voter that reads it there gives `took
 * itself out for its tables` as its reason (src/votes/votes.messages.js
 * checkReachable), so the stored vote says what it was for.
 */
export function hasTakenItselfOut() {
  return tookItselfOut;
}

/** True while settleTables runs: a catch up can outlast the check's interval. */
let settlingTables = false;

/**
 * One check. It never throws: an error is logged as `self-check failed:
 * <message>` and changes nothing, and the next check tries again.
 */
export async function selfCheck() {
  try {
    // 0. A validator that took itself out for its tables waits for the
    // others' vote, and joins again once it has passed.
    if (tookItselfOut) {
      await waitForTheVote();
      return;
    }

    // 1. Only a counted validator checks itself, and not in the middle of
    // a round, a vote or a join it leads.
    if (!isCounted() || isBusy()) {
      lastFinding = null;
      return;
    }

    // 2. What most of the others say. The own leader is read before the
    // look and again after it (step 3): the look takes up to the call
    // timeout, and a round that ends meanwhile hands the lead on.
    const leaderBefore = await findLeaderId();
    const sweep = await sweepHealth();
    if (!sweep.majority) {
      lastFinding = null;
      return;
    }

    // 3. The finding, the first that holds.
    const own = await ownTail();
    let finding = null;
    if (own.position > sweep.tail.position) {
      // Ahead of the others: no finding, whatever else differs.
    } else if (sweep.ignored !== null && sweep.ignored.includes(env.validator.id)) {
      finding = 'ignored by the network';
    } else if (sweep.tail.position > own.position) {
      finding = `behind the network (position ${own.position}, the network's ${sweep.tail.position})`;
    } else if (sweep.leader !== null) {
      // An own leader that moved during the look says nothing: the two
      // answers are from different moments. One that stood still and is
      // not the network's is the finding.
      const leaderId = await findLeaderId();
      if (leaderId === leaderBefore && sweep.leader !== leaderId) {
        finding = `names leader ${leaderId}, the network names ${sweep.leader}`;
      }
    }

    // 4. The sweep takes up to the call timeout: not counted or busy by now
    // means the finding is about a moment that has passed.
    if (!isCounted() || isBusy()) {
      lastFinding = null;
      return;
    }

    // The tables check's look (src/daddy/tables-check.js): one line when
    // this validator's hash of its seven waiting tables is not the one
    // that more than half of the counted validators show for the same
    // check. This only writes the line: it is none of the three findings
    // and is not remembered. What follows from tables that are off is
    // settleTables, after a check that found none of the three.
    const tablesLine = tablesFinding(sweep.tables);
    if (tablesLine !== null) console.log(`self-check: ${tablesLine}`);

    // 5. Nothing found: then the own tables (settleTables).
    if (finding === null) {
      lastFinding = null;
      await settleTables(sweep);
      return;
    }

    // 6. The first finding is remembered.
    if (lastFinding === null) {
      lastFinding = finding;
      console.log(`self-check: ${finding}`);
      return;
    }

    // 7. Two in a row, of whatever kind: join again.
    console.log(`self-check: ${finding}, twice in a row; joining again`);
    lastFinding = null;
    setCounted(false);
    startJoinLoop();
  } catch (err) {
    console.log(`self-check failed: ${err.message}`);
  }
}

/**
 * What this validator does about its own tables, after a check that found
 * none of the three findings (see the top of the file). `sweep` is that
 * check's look at the others. Nothing before this validator asks its own
 * break version of the others, nothing while its newest tables check is
 * not off, and nothing while an earlier call still runs. Off at two
 * checks in a row, it decides once for the newer check: it takes itself
 * out when enough validators stay; when not, it stays, with one line, and
 * the catch up runs as below. A check at which it stayed is not decided
 * again: the catch up may have mended the tables, which only the next
 * check shows. Otherwise the catch up of the tables, once for a check,
 * from the validators that show the network's hash for it, the next one
 * after this validator in the ring first. A catch up that changed a row
 * is followed by runLeader, as every other change of the waiting rows
 * is.
 */
async function settleTables(sweep) {
  if (settlingTables || askedBreakVersion() !== BREAK_VERSION) return;
  const standing = tablesStanding(sweep.tables);
  if (standing.length === 0 || !standing[0].off) return;
  const newest = standing[0];

  settlingTables = true;
  try {
    if (offAtTwoChecks(standing) && stayedAt !== newest.at) {
      const checks = `two checks in a row, of ${standing[1].at} and ${newest.at}`;
      const { active } = await findCounts();
      const counted = new Set((await findCountedPeers(env.validator.id)).map((peer) => peer.id));
      const staying = sweep.tables.filter(({ id }) => counted.has(id)).length;
      if (staying * 100 >= env.network.ignoreFloorUpPercent * active) {
        console.log(`self-check: tables differ from the network's at ${checks}; this validator takes itself out`);
        tookItselfOut = true;
        setCounted(false);
        return;
      }
      stayedAt = newest.at;
      console.log(`self-check: tables differ from the network's at ${checks}; this validator stays: without it ${staying} of ${active} active validators would count themselves, below the floor for a validator that is up`);
    }

    if (caughtUpFor === newest.at) return;
    caughtUpFor = newest.at;
    const own = env.validator.id;
    const sources = [
      ...newest.sources.filter((id) => id > own).sort((a, b) => a - b),
      ...newest.sources.filter((id) => id < own).sort((a, b) => a - b),
    ];
    const caught = await catchUpTables({ at: newest.at, hash: newest.network, sources });
    if (caught.done && caught.putIn + caught.takenOut + caught.replaced > 0) {
      runLeader().catch((err) => console.log(err));
    }
  } finally {
    settlingTables = false;
  }
}

/**
 * The wait of a validator that took itself out for its tables: one look
 * at the others' health. When most list this validator as ignored, the
 * vote has passed, and it joins again. Until then nothing: the others
 * vote when the next transaction or round meets this validator.
 */
async function waitForTheVote() {
  if (isCounted()) {
    tookItselfOut = false;
    return;
  }
  const sweep = await sweepHealth();
  if (!sweep.majority || sweep.ignored === null || !sweep.ignored.includes(env.validator.id)) return;
  console.log('self-check: voted out by the network after it took itself out; joining again');
  tookItselfOut = false;
  startJoinLoop();
}

/** Starts the check: every SELF_CHECK_EVERY_MS, the first time one interval from now. Starting it twice does nothing. */
export function startSelfCheck() {
  if (timer !== null) return;
  timer = setInterval(selfCheck, SELF_CHECK_EVERY_MS);
  timer.unref();
}

/** Stops the check; a check already running finishes on its own. */
export function stopSelfCheck() {
  if (timer === null) return;
  clearInterval(timer);
  timer = null;
}
