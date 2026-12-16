// The NBA's season as ESPN's scoreboards and standings tell it.
import {
  EspnCompetitionGame,
  validateSportsData,
} from "../../../../../shared/worker/sports-schema.js";
import {
  listEspnSeasonGames,
  nameEspnDayRequest,
  nameEspnNetworksRequest,
} from "../../../../../shared/worker/espn-adapter.js";
import {
  nameEspnStandingsRequest,
  readEspnStandingsTables,
} from "../../../../../shared/worker/espn-standings.js";
import { findTeamCodeByEspnId, TEAMS } from "../../../page/js/teams.js";

/** @typedef {import("../../../../../shared/worker/espn-adapter.js").EspnCompetitionFacts} EspnCompetitionFacts */

const ESPN_SPORT = "basketball/nba";

/** @param {string} month like 202612 */
export const nameMonthRequest = (month) => nameEspnNetworksRequest(ESPN_SPORT, month);
/** @param {string} day like 20261216 */
export const nameDayRequest = (day) => nameEspnDayRequest(ESPN_SPORT, day);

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
// The app names a season by the year it starts, as the league does, and ESPN by the year it ends.
/** @param {number} season */
export const nameStandingsRequest = (season) => nameEspnStandingsRequest(ESPN_SPORT, season + 1);

// ESPN answers for a season not yet begun with the last one's standings, whose games played the
// new season's wouldn't pass until its end, so a table counts only for the season it names.
/**
 * Whether ESPN's conference standings, trimmed, are the season's.
 * @param {any} answer
 * @param {number} season
 */
export function isSeasonStandings(answer, season) {
  const tables = answer?.children ?? [];
  return tables.length > 0 && tables.every((table) => table.standings?.season === season + 1);
}

// The NBA seeds its playoffs by conference, so only the conference table places a team. ESPN's
// clinch letters stand, as the NBA's own change from season to season.
/**
 * @param {{ conferences: any } | null} answers ESPN's conference standings, or null when not read
 * @param {any[] | undefined} savedStandings
 */
export const readStandings = (answers, savedStandings) =>
  readEspnStandingsTables(answers, savedStandings, {
    findTeam: findTeamCodeByEspnId,
    teams: Object.keys(TEAMS),
  });

const PHASES = { 1: "preseason", 2: "regular", 3: "playoffs", 5: "play-in" };
const ROUNDS = { RD16: 1, QTR: 2, SEMI: 3, FINAL: 4 };
const CUP_FINAL = "CC";

/**
 * @param {any} game
 * @param {EspnCompetitionFacts} facts
 */
function readNbaGame(game, { seasonType, competitionType, gameNumber }) {
  return validateSportsData(EspnCompetitionGame, {
    ...game,
    phase: seasonType === null ? undefined : PHASES[seasonType],
    isCupFinal: competitionType === CUP_FINAL,
    round: ROUNDS[competitionType ?? ""] ?? null,
    number: gameNumber,
  });
}

/**
 * The season's games between two NBA teams, by ESPN's ids, each from a day's scoreboard read now
 * where one lists it and otherwise from its month's, counting each game it couldn't read.
 * @param {any[]} months
 * @param {any[]} days
 */
export const listNbaGames = (months, days) =>
  listEspnSeasonGames(months, days, findTeamCodeByEspnId, readNbaGame);
