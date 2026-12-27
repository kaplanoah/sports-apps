// The season a request names.

export const LAST_SEASON = 2100;

/**
 * @typedef {object} SeasonParam
 * @property {string} rule what a request that names a season that isn't one is told
 * @property {(searchParams: URLSearchParams) => number | null | undefined} readNamedSeason the
 *   season a request names, undefined when it names none, or null when it isn't one
 * @property {(season: any) => boolean} isSeason whether a value is one of the league's seasons
 */

/**
 * The seasons a league's requests can name: its first through LAST_SEASON.
 * @param {object} league
 * @param {number} league.firstSeason
 * @returns {SeasonParam}
 */
export function createSeasonParam({ firstSeason }) {
  const isSeason = (/** @type {any} */ season) =>
    Number.isInteger(season) && season >= firstSeason && season <= LAST_SEASON;

  /** @param {URLSearchParams} searchParams */
  function readNamedSeason(searchParams) {
    if (!searchParams.has("season")) return undefined;
    const season = Number(searchParams.get("season"));
    return isSeason(season) ? season : null;
  }

  return {
    rule: `season must be a whole year between ${firstSeason} and ${LAST_SEASON}`,
    readNamedSeason,
    isSeason,
  };
}
