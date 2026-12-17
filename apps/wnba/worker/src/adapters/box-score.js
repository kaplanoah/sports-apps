import { readGameFacts } from "./game-facts.js";
import {
  BasketballBoxScore,
  PositiveId,
  validateSportsData,
} from "../../../../../shared/worker/sports-schema.js";
import { namePlayerIndexKey } from "#shared/page-search.js";
import { readStrictGameState } from "./wnba.js";
import { describeEspnBoxScore, isFromEspn } from "./espn-box-score.js";
import { createEspnGameReader } from "./lead.js";

import { LIVE_CACHE_SECONDS } from "../../../../../shared/worker/upstream.js";
import { createStoreIds } from "../../../../../shared/worker/basketball-season.js";
import { fetchWnbaJson } from "../wnba.js";

/** @typedef {import("../../../../../shared/worker/store-reads.js").ReadDoc} ReadDoc */
/** @typedef {import("../../../../../shared/worker/basketball-season.js").StoreIds} StoreIds */
/** @typedef {NonNullable<ReturnType<typeof import("./lead.js").readGame>> & { season: number, isCupFinal: boolean }} Game */

// The league's CDN has no box score for a game that hasn't started, and says so with a 403.
export const NOT_YET_STATUSES = [403, 404];

/** @param {any} boxScore */
export const isLeagueFinal = (boxScore) => boxScore?.state === "final" && !isFromEspn(boxScore);

/** @param {string} id */
export const nameBoxScoreRequest = (id) =>
  `https://cdn.wnba.com/static/json/liveData/boxscore/boxscore_${id}.json`;

// The feed writes durations like PT26M; whole minutes are all the sheet shows.
const readMinutes = (duration) => Number(String(duration ?? "").match(/^PT(\d+)M/)?.[1] ?? NaN);

/** @param {any} team the league's team in its box score */
const listPlayed = (team) =>
  (team.players ?? []).filter((player) => player.played === "1" && player.statistics);

/** @param {any} player @param {StoreIds} ids */
const describePlayer = ({ personId, firstName, familyName, statistics }, ids) => ({
  id: ids.player(personId),
  firstName,
  lastName: familyName,
  minutes: readMinutes(statistics.minutesCalculated),
  points: statistics.points,
  rebounds: statistics.reboundsTotal,
  assists: statistics.assists,
  fouls: statistics.foulsPersonal,
});

const describeTeamStats = (stats) => ({
  fieldGoals: [stats.fieldGoalsMade, stats.fieldGoalsAttempted],
  threePointers: [stats.threePointersMade, stats.threePointersAttempted],
  freeThrows: [stats.freeThrowsMade, stats.freeThrowsAttempted],
  rebounds: stats.reboundsTotal,
  assists: stats.assists,
  turnovers: stats.turnoversTotal,
  paintPoints: stats.pointsInThePaint,
  benchPoints: stats.benchPoints,
  biggestLead: stats.biggestLead,
});

/** @param {any} team @param {StoreIds} ids */
const describeTeam = (team, ids) => ({
  team: team.teamTricode,
  score: team.score,
  periods: (team.periods ?? []).map((period) => period.score),
  timeouts: team.timeoutsRemaining ?? null,
  stats: describeTeamStats(team.statistics ?? {}),
  players: listPlayed(team).map((player) => describePlayer(player, ids)),
});

/** @param {any} answer */
const hasBoxScore = (answer) => !!answer?.game?.homeTeam && !!answer.game.awayTeam;

/**
 * @param {any} response the league's box score
 * @param {StoreIds} ids the store's ids for its game and players
 */
export function describeBoxScore(response, ids) {
  const { game } = response;
  const stats = game.homeTeam.statistics ?? {};
  return validateSportsData(BasketballBoxScore, {
    id: ids.game(game.gameId),
    ...readGameFacts(game.gameId),
    state: readStrictGameState(game.gameStatus),
    period: game.period ?? null,
    leadChanges: stats.leadChanges ?? null,
    timesTied: stats.timesTied ?? null,
    away: describeTeam(game.awayTeam, ids),
    home: describeTeam(game.homeTeam, ids),
  });
}

/**
 * The store's ids for the game and the players the league's box score names, minted for each
 * player the ledger first sees while the store keeps minted IDs.
 * @param {import("../../../../../shared/worker/identity.js").RecordIds} recordIds
 * @param {any} response the league's box score
 * @param {{ id: string, season: number }} game the game as stored
 */
async function nameBoxScoreRecords(recordIds, response, { id, season }) {
  const { gameId, awayTeam, homeTeam } = response.game;
  const players = [...listPlayed(awayTeam), ...listPlayed(homeTeam)].map((player) => ({
    vendorId: String(validateSportsData(PositiveId, player.personId)),
    facts: { firstName: player.firstName, lastName: player.familyName, season },
  }));
  return createStoreIds({
    player: await recordIds.nameStoreIds("player", players),
    game: new Map([[String(gameId), id]]),
  });
}

/**
 * Reads a game's box score afresh: the league's, or, while the league doesn't answer, ESPN's once
 * ESPN has one, with the store's ids for the players its list of the season's names.
 * Without either, it fails as the league did.
 * @param {{ recordIds: import("../../../../../shared/worker/identity.js").RecordIds, fetchImpl?: (input: string, init: object) => Promise<Response>, espnGames?: import("./lead.js").EspnGameReader }} options
 */
export function createBoxScoreReader({
  recordIds,
  fetchImpl = (input, init) => fetch(input, init),
  espnGames = createEspnGameReader({ fetchImpl }),
}) {
  /**
   * The league's box score, naming its game and players by the store's IDs, failing as the league
   * does for a game it has none of when the league doesn't name the game.
   * @param {Game} game
   */
  async function fetchLeagueBoxScore(game) {
    const leagueId = await recordIds.nameLeagueId("game", game.id);
    if (leagueId === null)
      throw Object.assign(new Error("The WNBA doesn't name this game"), { status: 404 });
    const response = await fetchWnbaJson(
      fetchImpl,
      nameBoxScoreRequest(leagueId),
      LIVE_CACHE_SECONDS,
      hasBoxScore,
    );
    return describeBoxScore(response, await nameBoxScoreRecords(recordIds, response, game));
  }

  /**
   * @param {Game} game
   * @param {ReadDoc} readDoc
   * @param {() => Promise<any>} readSummary
   */
  async function readEspnBoxScore(game, readDoc, readSummary) {
    const summary = await readSummary();
    if (!summary) return null;
    const index = await readDoc(namePlayerIndexKey(game.season));
    return describeEspnBoxScore(summary, game, index);
  }

  /**
   * @param {Game} game
   * @param {ReadDoc} readDoc the store's documents
   * @param {() => Promise<any>} [readSummary] ESPN's summary of the game, as a caller that reads it
   *   anyway shares it
   */
  return async function readBoxScore(
    game,
    readDoc,
    readSummary = () => espnGames.fetchSummary(game, readDoc),
  ) {
    try {
      return await fetchLeagueBoxScore(game);
    } catch (error) {
      const backup = await readEspnBoxScore(game, readDoc, readSummary).catch(() => null);
      if (backup) return backup;
      throw error;
    }
  };
}
