import { nameScheduleKey } from "../../page/js/snapshot.js";
import { readKeptDoc } from "../../../../shared/worker/store-reads.js";

// Where the store keeps each season's record, and each game's box score and lead.

/** @param {number} year */
export const nameSeasonKey = (year) => `seasons/${year}`;

export const GAME_DETAILS_COLLECTION = "games";
export const GAME_DETAIL_FIELDS = ["boxScore", "lead"];

/** @param {string} id */
export const nameGameDetailsKey = (id) => `${GAME_DETAILS_COLLECTION}/${id}`;

/**
 * Every game of a season's schedule and record, each once: the schedule's, then its teams' nearest
 * games, then its record's, a later list's copy, which knows more of how the game went, replacing
 * an earlier one's.
 * @param {any} schedule the season's schedule as saved, or null
 * @param {any} record the season's record as saved, or null
 * @returns {any[]}
 */
export function joinSeasonGames(schedule, record) {
  const games = [
    ...(schedule?.games ?? []),
    ...(record?.nearestGames ?? []),
    ...(record?.games ?? []),
  ];
  return [...new Map(games.map((game) => [game.id, game])).values()];
}

/**
 * Every game the store keeps for a season, each once (`joinSeasonGames`).
 * @param {import("../../../../shared/worker/store-reads.js").ReadDoc} readDoc
 * @param {number} season
 */
export async function listStoredGames(readDoc, season) {
  const [schedule, record] = await Promise.all([
    readKeptDoc(readDoc, nameScheduleKey(season)),
    readKeptDoc(readDoc, nameSeasonKey(season)),
  ]);
  return joinSeasonGames(schedule, record);
}
