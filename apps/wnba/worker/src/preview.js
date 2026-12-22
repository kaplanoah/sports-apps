import { readTeams, describePreview } from "./adapters/preview.js";
import { respondError, respondJson } from "../../../../shared/worker/responses.js";
import { listStoredGames } from "./store-docs.js";
import { readAskedSeason } from "../../../../shared/worker/store-reads.js";
import { SEASON_PARAM } from "./wnba.js";
/** @typedef {import("../../../../shared/worker/store-reads.js").ReadDoc} ReadDoc */

export function createPreviewServer() {
  /**
   * @param {URL} url
   * @param {ReadDoc} readDoc the store's documents
   */
  async function servePreview(url, readDoc) {
    const teams = readTeams(url.searchParams);
    if (!teams)
      return respondError(400, "invalid_argument", "away and home must be two WNBA teams");
    const asked = await readAskedSeason(SEASON_PARAM, url.searchParams, readDoc);
    if (asked instanceof Response) return asked;
    const { season } = asked;
    const [away, home] = teams;
    const seasonGames = await listStoredGames(readDoc, season);
    if (seasonGames.length === 0)
      return respondError(404, "not_found", "The store keeps no schedule for that season");
    return respondJson(describePreview(seasonGames, { season, away, home }));
  }

  return { servePreview };
}
