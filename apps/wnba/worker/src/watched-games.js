import {
  createBoxScoreReader,
  describeBoxScoreGame,
  isFinalBoxScore,
} from "./adapters/box-score.js";
import { createEspnGameReader, describeGameLead } from "./adapters/lead.js";

// The details of each game a page has open, which the store reads with each update and pushes to
// the pages watching: its box score and its lead. A game that hasn't started has none, and one
// whose final box score is saved needs no more. A read that fails keeps what was saved.

/**
 * @param {{ recordIds: import("../../../../shared/worker/identity.js").RecordIds, identityLookup: ReturnType<typeof import("../../../../shared/worker/identity.js").createIdentityLookup> | null, fetchImpl?: (input: string, init: object) => Promise<Response> }} options
 */
export function createWatchedGameLoader({
  recordIds,
  identityLookup,
  fetchImpl = (input, init) => fetch(input, init),
}) {
  const espnGames = createEspnGameReader({ fetchImpl, identityLookup });
  const readBoxScore = createBoxScoreReader({ recordIds, espnGames });

  /**
   * @param {string} id
   * @param {any} snapshot
   * @param {any} stored the details saved last
   */
  return async function loadWatchedGame(id, snapshot, stored) {
    const found = [...snapshot.games, ...snapshot.nearestGames].find((each) => each.id === id);
    if (!found || found.state === "pre" || isFinalBoxScore(stored?.boxScore)) return null;
    const game = describeBoxScoreGame(found, snapshot.season);
    const summary = espnGames.fetchSummary(game);
    const [boxScore, lead] = await Promise.all([
      readBoxScore(game, () => summary).catch(() => stored?.boxScore ?? null),
      summary.then((read) => describeGameLead(game, read)).catch(() => stored?.lead ?? null),
    ]);
    return boxScore || lead ? { boxScore, lead } : null;
  };
}
