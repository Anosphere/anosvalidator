import { env } from '../config/env.js';

/**
 * The ignore list: what keeps one validator from sending another one the
 * same thing again and again.
 *
 * A validator that cannot write the chain links it was sent asks for them
 * again. Each answer is up to CHAIN_CHUNK_LINKS links, and it leaves
 * through the answering validator's doorman, whose traffic of a month is
 * limited. The asking validator gives up by itself after one pass
 * (src/garlic-chain/replay.service.js catchUp). This list is the other
 * side, for an asker that runs the code of before or was started again.
 * Each validator keeps its own, in this process's memory, and goes by what
 * it was asked itself. Nothing is voted on, nothing is sent to another
 * validator, and nothing is written to the database. A restart empties it.
 *
 * The read of the tables (src/daddy/tables-catch-up.js) has the same rule
 * in its own form, because one read is as large as everything that waits.
 *
 * Both go by IGNORED_SECONDS.
 */

/**
 * The chain links: for each validator that this one has sent links, the
 * `afterPosition` of the last request that it answered with links, when
 * (`answeredAt`, milliseconds), and until when that validator gets no
 * links from here (`until`, 0 while it is not on the list).
 */
const askers = new Map();

/** The tables: for each validator, the check of the last read that this one answered, and when its first page was answered. */
const readers = new Map();

/** How a refusal of chain links goes on after `validator N `: the asking side knows one by it (saysSameLinksTwice). */
const SAME_LINKS_TWICE = 'asked for the same links twice; no links from validator';

/**
 * Whether validator `id`'s request for the links after `afterPosition` is
 * refused: the reason, or null. A validator that catches up never repeats
 * a request, since its chain has grown after each answer. So one that asks
 * for the links after the same position as in the last request that this
 * validator answered, within IGNORED_SECONDS of that answer, could not
 * write them. It goes on the list for IGNORED_SECONDS, with one line, and
 * every request of its in that time is refused, which does not make the
 * time longer. A request for another position is answered: a validator
 * whose database was wiped asks from the beginning.
 */
export function refuseLinks(id, afterPosition, nowMs = Date.now()) {
  const entry = askers.get(id);
  if (entry === undefined) return null;
  const span = env.network.ignoredSeconds * 1000;
  if (entry.until <= nowMs) {
    if (entry.afterPosition !== afterPosition || nowMs - entry.answeredAt >= span) return null;
    entry.until = nowMs + span;
    console.log(`validator ${id} asks for the links after position ${afterPosition} a second time; on the ignore list until ${new Date(entry.until).toISOString()}`);
  }
  return `validator ${id} ${SAME_LINKS_TWICE} ${env.validator.id} until ${new Date(entry.until).toISOString()}`;
}

/** Keeps that this validator has answered validator `id`'s request for the links after `afterPosition` with links. */
export function noteLinksSent(id, afterPosition, nowMs = Date.now()) {
  askers.set(id, { afterPosition, answeredAt: nowMs, until: 0 });
}

/**
 * Whether `body`, the text of a 400 that another validator answered this
 * validator's request for links with, is that validator's refusal for its
 * ignore list.
 */
export function saysSameLinksTwice(body) {
  try {
    const { error } = JSON.parse(body);
    return typeof error === 'string' && error.startsWith(`validator ${env.validator.id} ${SAME_LINKS_TWICE}`);
  } catch {
    return false;
  }
}

/**
 * Whether validator `id`'s read of the tables for the check `at` is
 * refused: the reason, or null. A validator whose tables stay off reads at
 * every check for as long as it cannot take itself out
 * (src/validators/self-check.js). So this validator answers one
 * validator's read for one check in IGNORED_SECONDS: every page of that
 * check is answered, and a read for another check within that time is
 * refused. The validator that was refused asks the next one that shows
 * the network's hash (tables-catch-up.js catchUpTables).
 */
export function refuseRows(id, at, nowMs = Date.now()) {
  const entry = readers.get(id);
  if (entry !== undefined && entry.at === at) return null;
  const span = env.network.ignoredSeconds * 1000;
  if (entry !== undefined && nowMs - entry.answeredAt < span) {
    return `validator ${id} read the tables of validator ${env.validator.id} for the check of ${entry.at}; no tables rows from it until ${new Date(entry.answeredAt + span).toISOString()}`;
  }
  readers.set(id, { at, answeredAt: nowMs });
  return null;
}
