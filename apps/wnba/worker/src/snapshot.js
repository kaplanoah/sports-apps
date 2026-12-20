// Reads the WNBA's season from ESPN for the store, adding when each game seen live ended and each
// upcoming game's meetings, and reads moments apart share one trip to it.
import { createMemoryStorage } from "../../../../shared/worker/feed-keeper.js";
import { SNAPSHOT_REUSE_MS } from "../../../../shared/worker/basketball-season.js";
import { createReusedLoader } from "../../../../shared/worker/upstream.js";
import { createGameEnds } from "./game-ends.js";
import { createEspnGameReader, readEndTime } from "./adapters/lead.js";
import { listUpcomingMeetings } from "./adapters/preview.js";
import { wnba } from "./espn-season.js";

/** @param {Map<string, string>} ends */
const addEnd = (ends) => (/** @type {any} */ game) =>
  ends.has(game.id) ? { ...game, end: ends.get(game.id) } : game;

// A game can be both a playoff game and a team's nearest, and is watched once.
/** @param {{ games: any[], nearestGames: any[] }} snapshot */
const listWatchedGames = ({ games, nearestGames }) => [
  ...new Map([...games, ...nearestGames].map((game) => [game.id, game])).values(),
];

/**
 * @param {object} [options]
 * @param {(input: string, init: object) => Promise<Response>} [options.fetchImpl]
 * @param {() => number} [options.now]
 * @param {import("../../../../shared/worker/feed-keeper.js").FeedStorage} [options.storage]
 * @param {import("../../../../shared/worker/store-reads.js").ReadDoc} [options.readDoc]
 * @param {any} [options.identityLookup] the store's identity lookup, which names the season's games
 *   and ESPN's event for each
 */
export function createSnapshotLoader({
  fetchImpl = (input, init) => fetch(input, init),
  now = () => Date.now(),
  storage = createMemoryStorage(),
  readDoc = async () => null,
  identityLookup = null,
} = {}) {
  const season = wnba.createSnapshotLoader({ fetchImpl, now, storage, readDoc, identityLookup });
  const espnGames = createEspnGameReader({ fetchImpl, identityLookup });
  const gameEnds = createGameEnds({
    loadEndTime: (game) =>
      espnGames
        .fetchSummary({
          id: game.id,
          away: game.away.team,
          home: game.home.team,
          start: game.start,
        })
        .then(readEndTime),
    now,
    storage,
  });

  /**
   * @param {number} year
   * @param {number} requestedAt
   * @param {boolean} [verify]
   */
  async function fetchSnapshot(year, requestedAt, verify = false) {
    const read = await season.fetchSnapshot(year, requestedAt, verify);
    const ends = await gameEnds.readEnds(listWatchedGames(read));
    const snapshot = {
      ...read,
      games: read.games.map(addEnd(ends)),
      nearestGames: read.nearestGames.map(addEnd(ends)),
    };
    return { ...snapshot, meetings: listUpcomingMeetings(snapshot.schedule, snapshot) };
  }

  const loadReusedSnapshot = createReusedLoader(fetchSnapshot, SNAPSHOT_REUSE_MS, now);
  // A read to verify reads afresh rather than share a recent one.
  /** @type {(year: number, options?: { verify?: boolean }) => Promise<any>} */
  const loadSnapshot = (year, { verify = false } = {}) =>
    verify ? fetchSnapshot(year, now(), true) : loadReusedSnapshot(year);

  return { loadSnapshot };
}
