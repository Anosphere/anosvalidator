/**
 * The two numbers of the tables check (tables-check.js) and the form a
 * moment has in a line of the daddy table (daddy.queries.js). It imports
 * nothing, so the modules that append lines and the check itself can all
 * read it.
 *
 * The check: at every full five minutes of the clock a validator hashes
 * its seven derived tables as they would be six minutes before. The check
 * of 10:20:00 hashes the tables as they would be at 10:14:00, its cut:
 * whatever carries a date after the cut is left out, and a row that left
 * its table because of something dated after the cut counts as not
 * deleted. Every validator's hash for the same check has to be the same.
 */

/** How often the check runs, in milliseconds: at each full five minutes of the clock. */
export const CHECK_EVERY_MS = 5 * 60_000;

/** How far behind a check its cut lies, in milliseconds. */
export const CHECK_LAG_MS = 6 * 60_000;

/** 0000-01-01T00:00:00.000Z and 9999-12-31T23:59:59.999Z, in milliseconds. */
const FIRST_MS = -62_167_219_200_000;
const LAST_MS = 253_402_300_799_999;

/**
 * A moment as a line carries it: ISO 8601 in UTC with milliseconds, as
 * Date.prototype.toISOString writes it, so that two such strings compare
 * as their moments do. `value` is a Date, or a string that a signer or a
 * validator wrote. null when it is no date, or a date outside the years 0
 * to 9999, whose text would not sort with the others.
 */
export function lineMoment(value) {
  const ms = value instanceof Date ? value.getTime() : typeof value === 'string' ? Date.parse(value) : NaN;
  if (!(ms >= FIRST_MS && ms <= LAST_MS)) return null;
  return new Date(ms).toISOString();
}

/**
 * Whether some check's cut lies at or after `fromMs` and before `toMs`,
 * both in milliseconds. A row whose own moment is `fromMs` and that left
 * its table because of something dated `toMs` is in the tables as they
 * would be at such a cut, so the line that takes it out has to keep it.
 * With no such cut no check ever counts the row as not deleted, and the
 * line keeps nothing. Every validator decides alike, since both moments
 * are dates inside signed things and the cuts stand on the clock's full
 * five minutes. true as well when `fromMs` is no number: a row with no
 * date of its own counts as older than every cut.
 */
export function cutBetween(fromMs, toMs) {
  if (Number.isNaN(fromMs)) return true;
  const firstCut = Math.ceil((fromMs + CHECK_LAG_MS) / CHECK_EVERY_MS) * CHECK_EVERY_MS - CHECK_LAG_MS;
  return firstCut < toMs;
}
