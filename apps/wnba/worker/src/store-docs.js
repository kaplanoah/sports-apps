import { listSeasonGames } from "../../page/js/snapshot.js";
import { nameSchedulePath, nameSeasonPath } from "../../../../shared/page/store-path.js";
import { readKeptDoc } from "../../../../shared/worker/store-reads.js";

// Where the store keeps each game's box score and lead.

export const GAME_DETAILS_COLLECTION = "games";
export const GAME_DETAIL_FIELDS = ["boxScore", "lead"];

/** @param {string} id */
export const nameGameDetailsKey = (id) => `${GAME_DETAILS_COLLECTION}/${id}`;

/**
 * Every game the store keeps for a season, each once, as the page lists them (`listSeasonGames`).
 * @param {import("../../../../shared/worker/store-reads.js").ReadDoc} readDoc
 * @param {number} season
 */
export async function listStoredGames(readDoc, season) {
  const [schedule, record] = await Promise.all([
    readKeptDoc(readDoc, nameSchedulePath(season)),
    readKeptDoc(readDoc, nameSeasonPath(season)),
  ]);
  return listSeasonGames(record, schedule);
}
