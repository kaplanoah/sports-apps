import { composePlayer, readId, nameRanksKey, nameNumbersKey } from "./adapters/player.js";
import { respondError, respondJson } from "../../../../shared/worker/responses.js";
import { readAskedSeason, readSeasonDocs } from "../../../../shared/worker/store-reads.js";
import { SEASON_PARAM } from "./wnba.js";
import { nameRosterKey, readTeam } from "./adapters/roster.js";
/** @typedef {import("../../../../shared/worker/store-reads.js").ReadDoc} ReadDoc */

export function createPlayerServer() {
  /**
   * Her sheet from the store, which keeps every player's numbers as it goes: Not available yet for
   * a past season it hasn't filled, Try again for the current season before its first fill, and
   * null for a player it has no numbers or roster place for.
   * @param {{ id: string, team: string }} player
   * @param {import("../../../../shared/worker/store-reads.js").AskedSeason} asked
   * @param {ReadDoc} readDoc
   */
  async function readPlayer({ id, team }, asked, readDoc) {
    const { season } = asked;
    const {
      docs: [ranks, numbers, roster],
      unavailable,
    } = await readSeasonDocs(readDoc, asked, [
      nameRanksKey(season),
      nameNumbersKey(season, id),
      nameRosterKey(season, team),
    ]);
    if (unavailable) return unavailable;
    if (!ranks)
      return respondError(503, "not_ready", "The store hasn't saved the players yet. Try again.");
    return composePlayer({ id, team, season, numbers, roster, ranks });
  }

  /**
   * @param {URL} url
   * @param {ReadDoc} readDoc the store's documents
   */
  async function servePlayer(url, readDoc) {
    const id = readId(url.searchParams);
    if (!id) return respondError(400, "invalid_argument", "id must name a player");
    const team = readTeam(url.searchParams);
    if (!team) return respondError(400, "invalid_argument", "team must name a WNBA team");
    const asked = await readAskedSeason(SEASON_PARAM, url.searchParams, readDoc);
    if (asked instanceof Response) return asked;
    const player = await readPlayer({ id, team }, asked, readDoc);
    if (player instanceof Response) return player;
    if (!player)
      return respondError(404, "not_found", `The WNBA has no player ${id} in ${asked.season}`);
    return respondJson(player);
  }

  return { servePlayer };
}
