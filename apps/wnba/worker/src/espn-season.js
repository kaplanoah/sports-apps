// The WNBA's season as ESPN's scoreboards and standings tell it, its only source.
import { createEspnBasketball } from "../../../../shared/worker/espn-basketball.js";
import { REGULATION_PERIODS } from "../../page/js/periods.js";
import { BRACKET_ORDER } from "../../page/js/series.js";
import { SNAPSHOT_VERSION, countWinsNeeded } from "../../page/js/snapshot.js";
import { findTeamCodeByEspnId } from "../../page/js/teams.js";
import { ESPN_SPORT, ESPN_USER_AGENT } from "./espn.js";
import { identityPolicy } from "./identity-policy.js";

// A season's games run from its preseason in April through the Finals in October.
const SEASON_MONTHS = [4, 5, 6, 7, 8, 9, 10];

/**
 * The months of the season, like 202605, each with ESPN's scoreboard.
 * @param {number} season
 */
export const listSeasonMonths = (season) =>
  SEASON_MONTHS.map((month) => `${season}${String(month).padStart(2, "0")}`);

// ESPN marks a team out of the playoffs "e", where the app writes "o", and a team in by a letter of
// its own for how, which the app's "x" stands for.
/** @param {string | null} clincher */
const readClinch = (clincher) => (!clincher ? null : clincher === "e" ? "o" : "x");

/** @type {Record<number, string[]>} */
const SERIES_BY_ROUND = BRACKET_ORDER;

export const wnba = createEspnBasketball({
  name: "wnba",
  sport: ESPN_SPORT,
  userAgent: ESPN_USER_AGENT,
  listSeasonMonths,
  // The league releases a season's schedule late in the year before it.
  listPossibleSeasons: (year) => [year + 1, year, year - 1],
  rounds: { RD16: 1, SEMI: 2, FINAL: 3 },
  listsAllStar: true,
  findTeam: findTeamCodeByEspnId,
  countWinsNeeded,
  regulationPeriods: REGULATION_PERIODS,
  snapshotVersion: SNAPSHOT_VERSION,
  identityPolicy,
  // The WNBA seeds its playoffs league-wide, and its bracket lists the first round's series from
  // its top by the better seed in it, 1 against 8, 4 against 5, 2 against 7, and 3 against 6.
  seeding: {
    readPlace: (row) => row.place,
    readSlotOffset: () => 0,
    firstRoundSlots: { 1: 1, 4: 2, 2: 3, 3: 4 },
    nameSeriesAt: (round, position) => SERIES_BY_ROUND[round][position - 1],
  },
  standings: { nameSeason: (season) => season, isLeagueWide: true, readClinch },
});
