import {
  readTeams,
  nameMeetingsKey,
  describePreview,
  listKeptMeetings,
} from "./adapters/preview.js";
import { respondError, respondJson } from "../../../../shared/worker/responses.js";
import { readKeptDoc } from "../../../../shared/worker/store-reads.js";
import { listStoredGames } from "./store-docs.js";
import { SEASON_PARAM } from "./wnba.js";
/** @typedef {import("../../../../shared/worker/store-reads.js").ReadDoc} ReadDoc */

export function createPreviewServer({ now = () => Date.now() } = {}) {
  /**
   * @param {URL} url
   * @param {ReadDoc} readDoc the store's documents
   */
  async function servePreview(url, readDoc) {
    const season = SEASON_PARAM.readSeason(url.searchParams, now());
    if (season == null) return respondError(400, "invalid_argument", SEASON_PARAM.rule);
    const teams = readTeams(url.searchParams);
    if (!teams)
      return respondError(400, "invalid_argument", "away and home must be two WNBA teams");
    const [away, home] = teams;
    const kept = await readKeptDoc(readDoc, nameMeetingsKey(season, teams));
    if (kept) return respondJson({ season, away, home, meetings: listKeptMeetings(kept) });
    const seasonGames = await listStoredGames(readDoc, season);
    if (seasonGames.length === 0)
      return respondError(404, "not_found", "The store keeps no schedule for that season");
    return respondJson(describePreview(seasonGames, { season, away, home }));
  }

  return { servePreview };
}
