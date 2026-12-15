import { findTeamCodeByEspnId } from "../../../page/js/teams.js";
import { describeEspnBoxScore as describeBoxScore } from "../../../../../shared/worker/espn-adapter.js";
export { isFromEspn } from "../../../../../shared/worker/espn-adapter.js";

/**
 * @param {any} summary
 * @param {{ id: string, season: number, isCupFinal: boolean }} game the game as stored, with the
 *   season its players are listed in
 * @param {any} index
 */
export function describeEspnBoxScore(summary, { id, season, isCupFinal }, index) {
  const boxScore = describeBoxScore(summary, id, index, findTeamCodeByEspnId);
  return boxScore ? { ...boxScore, season, isCupFinal } : null;
}
