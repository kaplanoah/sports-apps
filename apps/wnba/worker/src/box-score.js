import { createEspnGameReader, readGame } from "./adapters/lead.js";
import { createBoxScoreReader, isLeagueFinal, NOT_YET_STATUSES } from "./adapters/box-score.js";
import { describeError, respondError, respondJson } from "../../../../shared/worker/responses.js";
import { readCurrentSeason, readKeptDoc } from "../../../../shared/worker/store-reads.js";
import { listStoredGames, nameGameDetailsKey } from "./store-docs.js";
import { SEASON_PARAM } from "./wnba.js";
/** @typedef {import("../../../../shared/worker/store-reads.js").ReadDoc} ReadDoc */
/** @typedef {import("./adapters/box-score.js").Game} Game */

/**
 * The game as the store keeps it in a season, the current one when the read names none, or null
 * when it keeps none.
 * @param {ReadDoc} readDoc
 * @param {number | undefined} named
 * @param {string} id
 */
async function findStoredGame(readDoc, named, id) {
  const season = named ?? (await readCurrentSeason(readDoc));
  if (season == null) return null;
  return (await listStoredGames(readDoc, season)).find((game) => game.id === id) ?? null;
}

/**
 * @param {{ recordIds: import("../../../../shared/worker/identity.js").RecordIds, fetchImpl?: (input: string, init: object) => Promise<Response>, espnGames?: import("./adapters/lead.js").EspnGameReader }} options
 */
export function createBoxScoreServer({
  recordIds,
  fetchImpl = (input, init) => fetch(input, init),
  espnGames = createEspnGameReader({ fetchImpl }),
}) {
  const readBoxScore = createBoxScoreReader({ recordIds, fetchImpl, espnGames });

  /**
   * @param {Game} game
   * @param {ReadDoc} readDoc
   */
  async function loadBoxScore(game, readDoc) {
    const kept = (await readKeptDoc(readDoc, nameGameDetailsKey(game.id)))?.boxScore;
    if (isLeagueFinal(kept)) return kept;
    return readBoxScore(game, readDoc);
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
      const stored = await findStoredGame(readDoc, season, named.id);
      if (!stored)
        return respondError(404, "not_found", "The store keeps no such game in that season");
      const game = { ...named, season: stored.season, isCupFinal: stored.isCupFinal };
      return respondJson(await loadBoxScore(game, readDoc));
    } catch (error) {
      if (NOT_YET_STATUSES.includes(/** @type {{ status?: number }} */ (error).status))
        return respondError(
          404,
          "not_found",
          "Neither the WNBA nor ESPN has a box score for that game yet",
        );
      return respondError(
        502,
        "upstream_error",
        `Couldn't read the WNBA or ESPN: ${describeError(error)}`,
      );
    }
  }

  return { serveBoxScore };
}
