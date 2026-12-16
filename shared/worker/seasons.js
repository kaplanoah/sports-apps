// The season a request names.

export const LAST_SEASON = 2100;

/**
 * @typedef {object} SeasonParam
 * @property {string} rule what a request that names a season that isn't one is told
 * @property {(searchParams: URLSearchParams) => number | null | undefined} readNamedSeason the
 *   season a request names, undefined when it names none, or null when it isn't one
 * @property {(searchParams: URLSearchParams, now: number) => number | null} readSeason the
 *   season a request names, the calendar's when it names none, or null when it isn't one
 */

/**
 * The seasons a league's requests can name: its first through LAST_SEASON.
 * @param {object} league
 * @param {number} league.firstSeason
 * @param {(now: number) => number} league.readCalendarSeason the season the calendar is in
 * @returns {SeasonParam}
 */
export function createSeasonParam({ firstSeason, readCalendarSeason }) {
  /** @param {URLSearchParams} searchParams */
  function readNamedSeason(searchParams) {
    if (!searchParams.has("season")) return undefined;
    const season = Number(searchParams.get("season"));
    const isValid = Number.isInteger(season) && season >= firstSeason && season <= LAST_SEASON;
    return isValid ? season : null;
  }

  return {
    rule: `season must be a whole year between ${firstSeason} and ${LAST_SEASON}`,
    readNamedSeason,
    readSeason: (searchParams, now) => {
      const named = readNamedSeason(searchParams);
      return named === undefined ? readCalendarSeason(now) : named;
    },
  };
}
