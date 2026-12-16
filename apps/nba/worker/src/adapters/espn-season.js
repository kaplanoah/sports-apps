// The NBA's season as ESPN's scoreboards and standings tell it.
import {
  EspnCompetitionGame,
  validateSportsData,
} from "../../../../../shared/worker/sports-schema.js";
import {
  listEspnSeasonGames,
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
// The app names a season by the year it starts, as the league does, and ESPN by the year it ends.
/** @param {number} season */
export const nameStandingsRequest = (season) => nameEspnStandingsRequest(ESPN_SPORT, season + 1);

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
const ALL_STAR = "ALLSTAR";

/**
 * @param {any} game
 * @param {EspnCompetitionFacts} facts
 */
function readNbaGame(game, { seasonType, competitionType, gameNumber }) {
  return validateSportsData(EspnCompetitionGame, {
    ...game,
    phase: seasonType === null ? undefined : PHASES[seasonType],
    isCupFinal: competitionType === CUP_FINAL,
    isAllStar: competitionType === ALL_STAR,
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
