import { readTeam, nameRosterKey } from "./adapters/roster.js";
import { respondError, respondJson } from "../../../../shared/worker/responses.js";
import { readAskedSeason, readSeasonDocs } from "../../../../shared/worker/store-reads.js";
import { SEASON_PARAM } from "./wnba.js";
/** @typedef {import("../../../../shared/worker/store-reads.js").ReadDoc} ReadDoc */

export function createRosterServer() {
  /**
   * A team's roster from the store, which keeps each team's as it goes: Not available yet for a
   * past season it hasn't filled, and Try again for one it hasn't saved yet.
   * @param {URL} url
   * @param {ReadDoc} readDoc the store's documents
   */
  async function serveRoster(url, readDoc) {
    const team = readTeam(url.searchParams);
    if (!team) return respondError(400, "invalid_argument", "team must name a WNBA team");
    const asked = await readAskedSeason(SEASON_PARAM, url.searchParams, readDoc);
    if (asked instanceof Response) return asked;
    const {
      docs: [saved],
      unavailable,
    } = await readSeasonDocs(readDoc, asked, [nameRosterKey(asked.season, team)]);
    if (unavailable) return unavailable;
    if (!saved)
      return respondError(503, "not_ready", "The store hasn't saved this roster yet. Try again.");
    return respondJson(saved);
  }

  return { serveRoster };
}
