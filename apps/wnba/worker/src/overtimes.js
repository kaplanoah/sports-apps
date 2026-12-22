import { REGULATION_PERIODS } from "../../page/js/periods.js";
import { isFinalBoxScore } from "./adapters/box-score.js";

// Which of a season's finals went to overtime, and how many overtimes each played, for search, from
// the periods in the final box score the store keeps for each, since the schedule leaves a final's
// period out.

/**
 * The season's finals that went past regulation, each by the store's id for it with how many
 * overtimes it played.
 * @param {number} season
 * @param {import("../../page/js/games-view.js").Game[]} games every game the store keeps for it
 * @param {Map<string, any>} boxScores each final's stored box score, by the store's id for it
 */
export function describeOvertimes(season, games, boxScores) {
  /** @type {Record<string, number>} */
  const overtimes = {};
  for (const game of games) {
    const boxScore = boxScores.get(game.id);
    if (game.state !== "final" || game.allStar || !isFinalBoxScore(boxScore)) continue;
    if (boxScore.period > REGULATION_PERIODS)
      overtimes[game.id] = boxScore.period - REGULATION_PERIODS;
  }
  return { season, games: overtimes };
}
