import { env } from '../config/env.js';
import { isObject } from '../util/is-object.js';

/**
 * The break version: one whole number that says which rules this code
 * runs. A pull raises it when a validator on the code of before can no
 * longer work with the others. Every validator shows its number on its
 * health page (src/health/health.service.js), and a validator that shows a
 * lower number than the reader asks for fails the reader's health check
 * (src/votes/votes.messages.js checkReachable). So the validators that
 * show a lower number are voted out, in a vote in which they have no vote,
 * and a leader that one of them asks to be taken back refuses it, with no
 * hold and no vote, until it has pulled (join.service.js
 * lowerBreakVersionOf). A leader looks at every counted validator's number
 * before a round and starts that vote (chain-ends.js,
 * validators.service.js leadRound).
 *
 * The switch goes by the clock. BREAK_VERSION_FROM in network/testnet.env,
 * the file that every pull brings, names one moment, so every validator
 * that has pulled holds the same one. A validator compares its own clock
 * with it each time a number is needed. No timer is set, so a validator
 * that is restarting at the moment misses nothing.
 *
 *   before the moment      it shows the number of before, and asks it
 *   from the moment on     it shows BREAK_VERSION, and for the pause it
 *                          still asks the number of before
 *   after the pause        it asks BREAK_VERSION of every validator that
 *                          it checks
 *
 * The pause is for clocks that differ: a validator whose clock is a few
 * seconds behind shows the new number before any other asks for it. No
 * transaction waits in the pause: each is taken and written as before.
 *
 * The number and the pause are constants and not settings: every validator
 * has to have the same two, and a commit gives that.
 */

/** The break version of this code. */
export const BREAK_VERSION = 1;

/** The pause after the moment, in milliseconds. */
export const BREAK_VERSION_PAUSE_MS = 10_000;

/** The number this validator shows on its health page at `nowMs`. */
export function shownBreakVersion(nowMs = Date.now()) {
  return nowMs >= env.network.breakVersionFromMs ? BREAK_VERSION : BREAK_VERSION - 1;
}

/** The number this validator asks of a validator that it checks at `nowMs`. */
export function askedBreakVersion(nowMs = Date.now()) {
  return nowMs >= env.network.breakVersionFromMs + BREAK_VERSION_PAUSE_MS ? BREAK_VERSION : BREAK_VERSION - 1;
}

/**
 * The number a health page shows. `body` is the page as
 * validators.client.js getHealth answers it. Its breakVersion when that is
 * a whole number of 0 or more, and 0 otherwise: the code of before the
 * break version shows none.
 */
export function breakVersionOf(body) {
  const shown = isObject(body) ? body.breakVersion : undefined;
  return Number.isInteger(shown) && shown >= 0 ? shown : 0;
}
