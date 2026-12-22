// Reads the WNBA's season from ESPN for the store, adding when each game seen live ended.
import { createMemoryStorage } from "../../../../shared/worker/feed-keeper.js";
import { createGameEnds } from "./game-ends.js";
import { createEspnGameReader, readEndTime } from "./adapters/lead.js";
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

  /** @param {any} read */
  async function addEnds(read) {
    const ends = await gameEnds.readEnds(listWatchedGames(read));
    return {
      ...read,
      games: read.games.map(addEnd(ends)),
      nearestGames: read.nearestGames.map(addEnd(ends)),
    };
  }

  return wnba.createSnapshotLoader({
    fetchImpl,
    now,
    storage,
    readDoc,
    identityLookup,
    addToSnapshot: addEnds,
  });
}
