import { createEspnGameReader, readGame } from "./adapters/lead.js";
import { createBoxScoreReader, isLeagueFinal, NOT_YET_STATUSES } from "./adapters/box-score.js";
import { describeError, respondError, respondJson } from "../../../../shared/worker/responses.js";
import { readKeptDoc } from "../../../../shared/worker/store-reads.js";
import { nameGameDetailsKey } from "./store-docs.js";
import { nameSeasonKey } from "./season-updater.js";
import { nameScheduleKey } from "../../page/js/snapshot.js";
import { SEASON_PARAM } from "./wnba.js";
/** @typedef {import("../../../../shared/worker/store-reads.js").ReadDoc} ReadDoc */
/** @typedef {import("./adapters/box-score.js").Game} Game */

/**
 * The game as the store keeps it in its season's schedule or record, or null when it keeps none.
 * @param {ReadDoc} readDoc
 * @param {number} season
 * @param {string} id
 */
async function findStoredGame(readDoc, season, id) {
  const [schedule, record] = await Promise.all([
    readKeptDoc(readDoc, nameScheduleKey(season)),
    readKeptDoc(readDoc, nameSeasonKey(season)),
  ]);
  const games = [
    ...(schedule?.games ?? []),
    ...(record?.games ?? []),
    ...(record?.nearestGames ?? []),
  ];
  return games.find((game) => game.id === id) ?? null;
}

export function createBoxScoreServer({
  fetchImpl = (input, init) => fetch(input, init),
  now = () => Date.now(),
  espnGames = createEspnGameReader({ fetchImpl }),
} = {}) {
  const readBoxScore = createBoxScoreReader({ fetchImpl, espnGames });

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
    const season = SEASON_PARAM.readSeason(url.searchParams, now());
    if (season == null) return respondError(400, "invalid_argument", SEASON_PARAM.rule);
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
