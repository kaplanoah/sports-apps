// The NBA's season as ESPN's scoreboards and standings tell it, its only source.
import { createEspnBasketball } from "../../../../shared/worker/espn-basketball.js";
import { nameSeries } from "#shared/playoff-rounds.js";
import { REGULATION_PERIODS } from "../../page/js/periods.js";
import { SNAPSHOT_VERSION, countWinsNeeded } from "../../page/js/snapshot.js";
import { findTeamCodeByEspnId } from "../../page/js/teams.js";
import { identityPolicy } from "./identity-policy.js";

// A season's games run from its preseason in October through the Finals in June.
const SEASON_MONTHS = [10, 11, 12, 1, 2, 3, 4, 5, 6];

/**
 * The months of the season that starts in `season`, like 202610, each with ESPN's scoreboard.
 * @param {number} season
 */
export const listSeasonMonths = (season) =>
  SEASON_MONTHS.map(
    (month) =>
      `${month >= SEASON_MONTHS[0] ? season : season + 1}${String(month).padStart(2, "0")}`,
  );

// The bracket lists each conference's first-round series from its top by the better seed in it, 1
// against 8, 4 against 5, 3 against 6, and 2 against 7, and the East's above the West's.
/** @type {Record<string, number>} */
const CONFERENCE_SLOTS = { East: 0, West: 4 };

export const nba = createEspnBasketball({
  name: "nba",
  sport: "basketball/nba",
  userAgent: "nba-page/1.0",
  listSeasonMonths,
  // The league releases a season's schedule in August, the year it starts.
  listPossibleSeasons: (year) => [year, year - 1],
  rounds: { RD16: 1, QTR: 2, SEMI: 3, FINAL: 4 },
  listsAllStar: false,
  findTeam: findTeamCodeByEspnId,
  countWinsNeeded,
  regulationPeriods: REGULATION_PERIODS,
  snapshotVersion: SNAPSHOT_VERSION,
  identityPolicy,
  // The NBA seeds its playoffs by conference, and ESPN's clinch letters stand, as the NBA's own
  // change from season to season.
  seeding: {
    readPlace: (row) => row.conferencePlace,
    readSlotOffset: (row) => CONFERENCE_SLOTS[row.conference],
    firstRoundSlots: { 1: 1, 4: 2, 3: 3, 2: 4 },
    nameSeriesAt: nameSeries,
  },
  // The app names a season by the year it starts, as the league does, and ESPN by the year it ends.
  standings: { nameSeason: (season) => season + 1, isLeagueWide: false },
});
