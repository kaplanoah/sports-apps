// The NBA's season as ESPN's scoreboards and standings tell it.
import {
  EspnCompetitionGame,
  validateSportsData,
} from "../../../../../shared/worker/sports-schema.js";
import {
  nameEspnNetworksRequest,
  nameEspnStandingsRequest,
  readEspnSeasonGames,
} from "../../../../../shared/worker/espn-adapter.js";
import { findTeamCodeByEspnId } from "../../../page/js/teams.js";

/** @typedef {import("../../../../../shared/worker/espn-adapter.js").EspnCompetitionFacts} EspnCompetitionFacts */

const ESPN_SPORT = "basketball/nba";

/** @param {string} month like 202612 */
export const nameMonthRequest = (month) => nameEspnNetworksRequest(ESPN_SPORT, month);
// The app names a season by the year it starts, as the league does, and ESPN by the year it ends.
/** @param {number} season */
export const nameStandingsRequest = (season) => nameEspnStandingsRequest(ESPN_SPORT, season + 1);

const PHASES = { 1: "preseason", 2: "regular", 3: "playoffs", 5: "play-in" };
const ROUNDS = { RD16: 1, QTR: 2, SEMI: 3, FINAL: 4 };
const CUP_FINAL = "CC";
const ALL_STAR = "ALLSTAR";

/** @param {any} side */
const dropSeriesWins = (side) => ({ ...side, seriesWins: null });

/**
 * @param {any} game
 * @param {EspnCompetitionFacts} facts
 */
function readNbaGame(game, { seasonType, competitionType, gameNumber }) {
  const phase = seasonType === null ? undefined : PHASES[seasonType];
  const isPlayoffs = phase === "playoffs";
  return validateSportsData(EspnCompetitionGame, {
    ...game,
    phase,
    isCupFinal: competitionType === CUP_FINAL,
    isAllStar: competitionType === ALL_STAR,
    round: ROUNDS[competitionType ?? ""] ?? null,
    number: gameNumber,
    home: isPlayoffs ? game.home : dropSeriesWins(game.home),
    away: isPlayoffs ? game.away : dropSeriesWins(game.away),
  });
}

/**
 * The season's games from ESPN's scoreboards, by ESPN's ids, counting each game it couldn't read.
 * @param {any[]} answers
 */
export const readNbaGames = (answers) =>
  readEspnSeasonGames(answers, findTeamCodeByEspnId, readNbaGame);
