import { readGame } from "./adapters/lead.js";
import {
  createBoxScoreReader,
  describeBoxScoreGame,
  NOT_YET_MESSAGE,
} from "./adapters/box-score.js";
import { describeError, respondError, respondJson } from "../../../../shared/worker/responses.js";
import { readCurrentSeason, readKeptDoc } from "../../../../shared/worker/store-reads.js";
import { listStoredGames, nameGameDetailsKey } from "./store-docs.js";
import { SEASON_PARAM } from "./wnba.js";
/** @typedef {import("../../../../shared/worker/store-reads.js").ReadDoc} ReadDoc */
/** @typedef {import("./adapters/box-score.js").Game} Game */

/**
 * The game as the store keeps it in a season, the current one when the read names none, as its box
 * score reads it, or null when the store keeps none.
 * @param {ReadDoc} readDoc
 * @param {number | undefined} named
 * @param {string} id
 */
async function findStoredGame(readDoc, named, id) {
  const season = named ?? (await readCurrentSeason(readDoc));
  if (season == null) return null;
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
    if (kept?.state === "final") return kept;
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
    const season = SEASON_PARAM.readNamedSeason(url.searchParams);
    if (season === null) return respondError(400, "invalid_argument", SEASON_PARAM.rule);
    try {
      const game = await findStoredGame(readDoc, season, named.id);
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
