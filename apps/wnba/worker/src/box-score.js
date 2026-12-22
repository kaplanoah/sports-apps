import { readGame } from "./adapters/lead.js";
import {
  createBoxScoreReader,
  describeBoxScoreGame,
  isFinalBoxScore,
  NOT_YET_MESSAGE,
} from "./adapters/box-score.js";
import { describeError, respondError, respondJson } from "../../../../shared/worker/responses.js";
import { readAskedSeason, readKeptDoc } from "../../../../shared/worker/store-reads.js";
import { listStoredGames, nameGameDetailsKey } from "./store-docs.js";
import { SEASON_PARAM } from "./wnba.js";
/** @typedef {import("../../../../shared/worker/store-reads.js").ReadDoc} ReadDoc */
/** @typedef {import("./adapters/box-score.js").Game} Game */

/**
 * The game as the store keeps it in a season, as its box score reads it, or null when the store
 * keeps none.
 * @param {ReadDoc} readDoc
 * @param {number} season
 * @param {string} id
 */
async function findStoredGame(readDoc, season, id) {
  const stored = (await listStoredGames(readDoc, season)).find((game) => game.id === id);
  return stored ? describeBoxScoreGame(stored, season) : null;
}

/**
 * @param {{ recordIds: import("../../../../shared/worker/identity.js").RecordIds, espnGames?: import("./adapters/lead.js").EspnGameReader }} options
 */
export function createBoxScoreServer({ recordIds, espnGames }) {
  const readBoxScore = createBoxScoreReader({ recordIds, espnGames });

  /**
   * @param {Game} game
   * @param {ReadDoc} readDoc
   */
  async function loadBoxScore(game, readDoc) {
    const kept = (await readKeptDoc(readDoc, nameGameDetailsKey(game.id)))?.boxScore;
    if (isFinalBoxScore(kept)) return kept;
    return readBoxScore(game);
  }

  /**
   * @param {URL} url
   * @param {ReadDoc} readDoc the store's documents
   */
  async function serveBoxScore(url, readDoc) {
    const named = readGame(url.searchParams);
    if (!named)
      return respondError(
        400,
        "invalid_argument",
        "id, away, home, and start must name a WNBA game",
      );
    try {
      const asked = await readAskedSeason(SEASON_PARAM, url.searchParams, readDoc);
      if (asked instanceof Response) return asked;
      const game = await findStoredGame(readDoc, asked.season, named.id);
      if (!game)
        return respondError(404, "not_found", "The store keeps no such game in that season");
      return respondJson(await loadBoxScore(game, readDoc));
    } catch (error) {
      if (/** @type {{ status?: number }} */ (error).status === 404)
        return respondError(404, "not_found", NOT_YET_MESSAGE);
      return respondError(502, "upstream_error", `Couldn't read ESPN: ${describeError(error)}`);
    }
  }

  return { serveBoxScore };
}
