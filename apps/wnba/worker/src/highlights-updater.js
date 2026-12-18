import { createHighlightsJob } from "../../../../shared/worker/highlights-job.js";
import { readCurrentSeason } from "../../../../shared/worker/store-reads.js";
import { listStoredGames } from "./store-docs.js";
import { createHighlightsReader, nameHighlightsKey } from "./adapters/highlights.js";
import { createEspnGameReader } from "./adapters/lead.js";

// Keeps each of the current season's finals' highlights, as the shared job reads them over the
// hours after each game (highlights-job.js). A game from a season before is read on a tap.

// A game the store didn't see end ends about two and a half hours after it starts.
const GAME_LENGTH_MS = 2.5 * 60 * 60 * 1000;

/**
 * The current season's finals, each once, newest first: the season's own copy of a game, which
 * knows when it ended, before the schedule's.
 * @param {import("../../../../shared/worker/season-store.js").JobContext} context
 */
async function listCurrentFinals(context) {
  const season = await readCurrentSeason(context.docs.read);
  if (!season) return null;
  const finals = (await listStoredGames(context.docs.read, season))
    .filter((game) => game.state === "final" && !game.allStar)
    .sort((first, second) => Date.parse(second.start) - Date.parse(first.start));
  return { season, games: finals };
}

export function createHighlightsUpdater() {
  return createHighlightsJob({
    listFinals: listCurrentFinals,
    gameLengthMs: GAME_LENGTH_MS,
    readHighlights: async (context, game) => ({
      highlights: await createHighlightsReader({
        espnGames: createEspnGameReader({
          fetchImpl: context.fetchImpl,
          identityLookup: context.identityLookup,
        }),
      })({
        id: game.id,
        away: game.away.team,
        home: game.home.team,
        start: game.start,
      }),
      isFinished: true,
    }),
    nameKey: nameHighlightsKey,
  });
}
