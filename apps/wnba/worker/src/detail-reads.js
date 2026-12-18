import { PLAYER_JOB } from "./player-updater.js";
import { createEspnGameReader, GAME_PARAMETERS } from "./adapters/lead.js";
import { createDetailReads } from "../../../../shared/worker/detail-reads.js";
import { createBoxScoreServer } from "./box-score.js";
import { createHighlightsServer } from "./highlights.js";
import { nameHighlightsKey } from "./adapters/highlights.js";
import { nameGameDetailsKey } from "./store-docs.js";
import { createLeadServer } from "./lead.js";
import { createPlayerServer } from "./player.js";
import { createPreviewServer } from "./preview.js";
import { createRosterServer } from "./roster.js";

/** @type {Record<string, import("../../../../shared/worker/detail-reads.js").DetailRead>} */
export const DETAIL_READS = {
  "/box-score": {
    parameters: [...GAME_PARAMETERS, "season"],
    read: (services, url) => services.boxScore.serveBoxScore(url, services.docs.read),
    nameKey: (url) => nameGameDetailsKey(url.searchParams.get("id")),
    field: "boxScore",
    ids: { id: "game" },
  },
  "/highlights": {
    parameters: GAME_PARAMETERS,
    read: (services, url) => services.highlights.serveHighlights(url, services.docs.read),
    nameKey: (url) => nameHighlightsKey(url.searchParams.get("id")),
    ids: { id: "game" },
  },
  "/lead": {
    parameters: GAME_PARAMETERS,
    read: (services, url) => services.lead.serveLead(url, services.docs.read),
    nameKey: (url) => nameGameDetailsKey(url.searchParams.get("id")),
    field: "lead",
    ids: { id: "game" },
  },
  "/player": {
    parameters: ["id", "team", "season"],
    read: (services, url) =>
      services.player.servePlayer(url, services.docs.read, services.countRead),
    ids: { id: "player" },
  },
  "/preview": {
    parameters: ["away", "home", "season"],
    read: (services, url) => services.preview.servePreview(url, services.docs.read),
  },
  "/roster": {
    parameters: ["team", "season"],
    read: (services, url) => services.rosters.serveRoster(url, services.docs.read),
  },
};

/** @param {import("../../../../shared/worker/season-store.js").DetailContext} context */
export function createReadDetail({
  docs,
  fetchImpl,
  now,
  storage,
  countLeagueRead,
  recordIds,
  identityLookup,
}) {
  const espnGames = createEspnGameReader({ fetchImpl, identityLookup });
  const rosters = createRosterServer({ recordIds, fetchImpl, now });
  const services = {
    docs,
    rosters,
    boxScore: createBoxScoreServer({ recordIds, fetchImpl, espnGames }),
    highlights: createHighlightsServer({ fetchImpl, espnGames }),
    lead: createLeadServer({ fetchImpl, espnGames }),
    player: createPlayerServer({ recordIds, fetchImpl, now, loadRoster: rosters.loadRoster }),
    preview: createPreviewServer({ fetchImpl, now }),
    countRead: () => countLeagueRead(PLAYER_JOB),
  };
  return createDetailReads(DETAIL_READS, { storage, now, docs, services, recordIds });
}
