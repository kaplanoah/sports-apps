import { BasketballBoxScore } from "../../../../../shared/worker/sports-schema.js";
import { identityPolicy } from "../identity-policy.js";
import { describeEspnBoxScore, listBoxScorePlayers } from "./espn-box-score.js";
import { createEspnGameReader } from "./lead.js";
import { namePlayerIds } from "../store-ids.js";

/** @typedef {import("../../../../../shared/worker/identity.js").RecordIds} RecordIds */
/** @typedef {{ season?: number, isCupFinal?: boolean, round?: number }} GameFacts */
/**
 * A game as ESPN's summary finds it, with the facts its box score carries.
 * @typedef {{ id: string, away: string, home: string, start: string, facts: GameFacts }} Game
 */

export const NOT_YET_MESSAGE = "ESPN has no box score for that game yet";

/**
 * Whether a box score the store keeps is a valid one of a game ESPN gives as over, the only kind
 * the players' game logs and the season's overtimes count, and the kind the details job stops
 * reading a final for.
 * @param {unknown} boxScore
 */
export const isFinalBoxScore = (boxScore) =>
  BasketballBoxScore.safeParse(boxScore).success &&
  /** @type {{ state: string }} */ (boxScore).state === "final";

/**
 * A game the store keeps, as its box score reads it.
 * @param {any} stored the game as the store keeps it in a season
 * @param {number} season
 * @returns {Game}
 */
export const describeBoxScoreGame = (stored, season) => ({
  id: stored.id,
  away: stored.away.team,
  home: stored.home.team,
  start: stored.start,
  facts: /** @type {GameFacts} */ (identityPolicy.readGameFacts(stored, season)),
});

/**
 * Reads a game's box score afresh from ESPN's summary of it, naming each player by the store's id
 * for her. Without one, it fails with a 404.
 * @param {{ recordIds: RecordIds, espnGames?: import("./lead.js").EspnGameReader }} options
 */
export function createBoxScoreReader({ recordIds, espnGames = createEspnGameReader() }) {
  /**
   * @param {Game} game
   * @param {() => Promise<any>} [readSummary] ESPN's summary of the game, as a caller that reads it
   *   anyway shares it
   */
  return async function readBoxScore(game, readSummary = () => espnGames.fetchSummary(game)) {
    const summary = await readSummary();
    const boxScore =
      summary &&
      describeEspnBoxScore(
        summary,
        { id: game.id, ...game.facts },
        await namePlayerIds(
          recordIds,
          game.facts.season,
          listBoxScorePlayers(summary).map(({ espnId, firstName, lastName, team, number }) => ({
            id: espnId,
            facts: { firstName, lastName, team, number },
          })),
        ),
      );
    if (!boxScore) throw Object.assign(new Error(NOT_YET_MESSAGE), { status: 404 });
    return boxScore;
  };
}
