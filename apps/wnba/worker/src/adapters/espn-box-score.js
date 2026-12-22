import { findTeamCodeByEspnId } from "../../../page/js/teams.js";
import {
  describeEspnBoxScore as describeBoxScore,
  listEspnBoxScorePlayers,
} from "../../../../../shared/worker/espn-adapter.js";

/**
 * Every player ESPN's summary of a game says played, by ESPN's id, with her name, team and number.
 * @param {any} summary ESPN's game summary, or null
 */
export const listBoxScorePlayers = (summary) =>
  listEspnBoxScorePlayers(summary, findTeamCodeByEspnId);

/**
 * ESPN's summary of a game as its box score, or null before ESPN has one.
 * @param {any} summary ESPN's game summary
 * @param {{ id: string, season?: number, isCupFinal?: boolean, round?: number | null }} game the
 *   store's id for the game, with the facts its box score carries
 * @param {Map<string, string>} playerIds the store's id of each player, by ESPN's
 */
export const describeEspnBoxScore = (summary, game, playerIds) =>
  describeBoxScore(summary, game, playerIds, findTeamCodeByEspnId);
