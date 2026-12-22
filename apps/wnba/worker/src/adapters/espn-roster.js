import {
  nameEspnPlayerStatsRequest,
  nameEspnRosterRequest as nameRosterRequest,
  readEspnPlayerStats,
  readEspnRoster,
} from "../../../../../shared/worker/espn-adapter.js";
import { TEAMS } from "../../../page/js/teams.js";
import { ESPN_SPORT, fetchEspnJson } from "../espn.js";

/** @typedef {ReturnType<typeof readEspnRoster>} EspnRoster */
/** @typedef {ReturnType<typeof readEspnPlayerStats>} EspnPlayerStats */

/**
 * @param {string} team
 * @param {number} season
 */
export const nameEspnRosterRequest = (team, season) =>
  nameRosterRequest(ESPN_SPORT, String(TEAMS[team].espnId), season);

/**
 * A team's roster for a season, as ESPN answers it.
 * @param {(input: string, init: object) => Promise<Response>} fetchImpl
 * @param {string} team
 * @param {number} season
 */
export const fetchEspnRoster = async (fetchImpl, team, season) =>
  readEspnRoster(await fetchEspnJson(fetchImpl, nameEspnRosterRequest(team, season), null));

/**
 * @param {number} season
 * @param {number} page counted from 1
 */
export const nameEspnStatsRequest = (season, page) =>
  nameEspnPlayerStatsRequest(ESPN_SPORT, season, page);

/**
 * @param {(input: string, init: object) => Promise<Response>} fetchImpl
 * @param {number} season
 * @param {number} page
 */
const fetchStatsPage = async (fetchImpl, season, page) =>
  readEspnPlayerStats(await fetchEspnJson(fetchImpl, nameEspnStatsRequest(season, page), null));

// A season's players fill one page; an answer claiming more is refused rather than followed.
const MAX_STATISTICS_PAGES = 4;

/**
 * Every player's regular season in a season, as ESPN's statistics answer it, from every page they
 * take. Throws when a page answers for a season other than the one asked, or the answer claims
 * more pages than a season's players could fill.
 * @param {(input: string, init: object) => Promise<Response>} fetchImpl
 * @param {number} season
 * @returns {Promise<EspnPlayerStats>}
 */
export async function fetchEspnPlayerStats(fetchImpl, season) {
  const first = await fetchStatsPage(fetchImpl, season, 1);
  if (first.pages > MAX_STATISTICS_PAGES)
    throw new Error("ESPN's statistics claimed more pages than a season's players fill");
  const later = await Promise.all(
    Array.from({ length: Math.max(first.pages - 1, 0) }, (_, index) =>
      fetchStatsPage(fetchImpl, season, index + 2),
    ),
  );
  const pages = [first, ...later];
  if (pages.some((page) => page.season !== season))
    throw new Error("ESPN's statistics answered for another season");
  return { season, pages: first.pages, players: pages.flatMap((page) => page.players) };
}
