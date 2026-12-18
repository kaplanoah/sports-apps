// How each document the WNBA's store keeps names its games and players, so the store can move them
// to the IDs another ID mode names them by. The shared catalog names what every store keeps.
import {
  renameRecordGames,
  renameScheduleGames,
  SEASON_RECORD_PARTS,
  SEASON_SCHEDULE_PARTS,
} from "../../../../shared/worker/basketball-documents.js";
import { nameSchedulePath, nameSeasonPath } from "../../../../shared/page/store-path.js";
import { namePlayerIndexKey } from "../../../../shared/page/page-search.js";
import { readJobInnerKey } from "../../../../shared/worker/background-job.js";
import { nameStoredFeedKey } from "../../../../shared/worker/feed-keeper.js";
import {
  drop,
  keep,
  readRecordKey,
  renameKeys,
} from "../../../../shared/worker/identity-migration.js";
import { nameOvertimesKey } from "../../page/js/search-pages.js";
import { nameHighlightsKey } from "./adapters/highlights.js";
import { nameNumbersKey, nameRanksKey } from "./adapters/player.js";
import { nameMeetingsKey } from "./adapters/preview.js";
import { nameRosterKey } from "./adapters/roster.js";
import { GAME_ENDS_KEY, renameGameEnds } from "./game-ends.js";
import { RETIRED_MATCHES } from "./game-details-updater.js";
import { ALL_FILLED_KEY, FILLED_PREFIX } from "./player-updater.js";
import { nameAveragesKey } from "./season-averages.js";
import { nameGameDetailsKey } from "./store-docs.js";

/** @typedef {import("../../../../shared/worker/identity-migration.js").StoreRecordRename} StoreRecordRename */
/** @typedef {import("../../../../shared/worker/identity-migration.js").RecordIds} RecordIds */

/**
 * The season a key of a season's collection names and what follows it, or null for a key naming
 * none. A matcher below takes a key only once its naming function gives that key back from them.
 * @param {string} key
 */
function splitSeasonKey(key) {
  const start = key.indexOf("/") + 1;
  const season = Number(key.slice(start, start + 4));
  return Number.isInteger(season) ? { season, rest: key.slice(start + 5) } : null;
}

/**
 * Whether a key is the one a naming function gives a season and what follows it.
 * @param {(season: number, rest: string) => string} nameKey
 */
const matchesSeasonKey = (nameKey) => (/** @type {string} */ key) => {
  const parts = splitSeasonKey(key);
  return parts !== null && nameKey(parts.season, parts.rest) === key;
};

/**
 * Each record of a list under the ID it takes.
 * @param {any[]} records
 * @param {(id: string) => string | null} renameId
 */
const renameListIds = (records, renameId) =>
  records.map((record) => ({ ...record, id: renameId(record.id) }));

/**
 * A document whose `players` list names players, with each under the ID she takes.
 * @type {StoreRecordRename["rename"]}
 */
const renamePlayerList = (key, value, ids) => ({
  key,
  value: { ...value, players: renameListIds(value.players, ids.player) },
});

/** @type {StoreRecordRename["rename"]} */
const renameSeason = (key, value, ids) => {
  const record = renameRecordGames(value, ids);
  return {
    key,
    value: record.leaders
      ? { ...record, leaders: renameListIds(record.leaders, ids.player) }
      : record,
  };
};

/** @type {StoreRecordRename["rename"]} */
const renameSchedule = (key, value, ids) => ({ key, value: renameScheduleGames(value, ids) });

/** @type {StoreRecordRename["rename"]} */
const renamePlayerNumbers = (key, value, ids) => {
  const { season, rest: playerId } = /** @type {{ season: number, rest: string }} */ (
    splitSeasonKey(key)
  );
  return {
    key: nameNumbersKey(season, /** @type {string} */ (ids.player(playerId))),
    value: {
      ...value,
      lastGame: value.lastGame && { ...value.lastGame, gameId: ids.game(value.lastGame.gameId) },
      playoffPoints: renameKeys(value.playoffPoints, ids.game),
    },
  };
};

/** @type {StoreRecordRename["rename"]} */
const renameOvertimes = (key, value, ids) => ({
  key,
  value: { ...value, games: renameKeys(value.games, ids.game) },
});

// A box score's player the ledger doesn't know has no sheet to open, as one ESPN's box score names
// whom the season's list of players doesn't.
/** @param {any} side @param {RecordIds} ids */
const renameBoxScoreSide = (side, ids) => ({
  ...side,
  players: side.players.map((/** @type {any} */ player) => ({
    ...player,
    id: player.id === null ? null : ids.find("player", String(player.id)),
  })),
});

/** @type {StoreRecordRename["rename"]} */
const renameGameDetails = (key, value, ids) => {
  const id = /** @type {string} */ (ids.game(key.slice(nameGameDetailsKey("").length)));
  const { boxScore } = value;
  return {
    key: nameGameDetailsKey(id),
    value: {
      ...value,
      boxScore: boxScore && {
        ...boxScore,
        id,
        away: renameBoxScoreSide(boxScore.away, ids),
        home: renameBoxScoreSide(boxScore.home, ids),
      },
    },
  };
};

/**
 * A document kept under its game's ID that also names it in its own `id`.
 * @param {(id: string) => string} nameKey
 * @returns {StoreRecordRename["rename"]}
 */
const renameGameDocument = (nameKey) => (key, value, ids) => {
  const id = /** @type {string} */ (ids.game(key.slice(nameKey("").length)));
  return { key: nameKey(id), value: { ...value, id } };
};

/**
 * Whether a key is a document of a collection kept under a game's ID.
 * @param {(id: string) => string} nameKey
 */
const matchesGameKey = (nameKey) => {
  const collection = nameKey("").slice(0, -1);
  return (/** @type {string} */ key) => readRecordKey(collection, "game", key) !== null;
};

/** @type {StoreRecordRename["rename"]} */
const renameKeptGameEnds = (key, value, ids) => ({
  key,
  value: renameGameEnds(value, (id) => ids.find("game", id)),
});

/**
 * Every document the WNBA's store keeps beyond the shared catalog, and how it takes other IDs.
 * @type {StoreRecordRename[]}
 */
export const WNBA_RECORD_RENAMES = [
  { matches: matchesSeasonKey(nameSeasonPath), rename: renameSeason, parts: SEASON_RECORD_PARTS },
  {
    matches: matchesSeasonKey(nameSchedulePath),
    rename: renameSchedule,
    parts: SEASON_SCHEDULE_PARTS,
  },
  { matches: matchesSeasonKey(nameAveragesKey), rename: renamePlayerList },
  { matches: matchesSeasonKey(namePlayerIndexKey), rename: renamePlayerList },
  { matches: matchesSeasonKey(nameRosterKey), rename: renamePlayerList },
  { matches: matchesSeasonKey(nameNumbersKey), rename: renamePlayerNumbers },
  { matches: matchesSeasonKey(nameOvertimesKey), rename: renameOvertimes },
  { matches: matchesSeasonKey(nameRanksKey), rename: keep },
  {
    matches: matchesSeasonKey((season, teams) => nameMeetingsKey(season, teams.split("-"))),
    rename: keep,
  },
  { matches: matchesGameKey(nameGameDetailsKey), rename: renameGameDetails },
  { matches: matchesGameKey(nameHighlightsKey), rename: renameGameDocument(nameHighlightsKey) },
  { matches: (key) => key.startsWith(`${RETIRED_MATCHES}/`), rename: drop },
  { matches: (key) => key === nameStoredFeedKey(GAME_ENDS_KEY), rename: renameKeptGameEnds },
  {
    matches: (key) => {
      const inner = readJobInnerKey(key);
      return inner !== null && (inner === ALL_FILLED_KEY || inner.startsWith(FILLED_PREFIX));
    },
    rename: keep,
  },
];
