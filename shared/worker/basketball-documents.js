import { isSameJson } from "#shared/compare.js";
import { mapById } from "#shared/nearest-games.js";
import { nameSchedulePath, nameSeasonPath } from "../page/store-path.js";
import { compareStarts } from "./basketball-season.js";
import { countGamesPlayed } from "./espn-standings.js";
import { listSourceOrder } from "./source-merge.js";

// A basketball league's season documents, its record and its schedule, as the store merges them
// part by part from each source that answered: each game is one part, which the record's playoff
// games and each team's nearest games share.

export const STATE_ORDER = { pre: 0, live: 1, final: 2 };

/** @param {string} id */
export const nameGamePart = (id) => `games/${id}`;

// What the store adds to a game as it saves it isn't any source's, and association guards belong
// to internal reminder facts, never page-facing game documents.
/** @param {any} game */
export function readGamePart(game) {
  const { finalAt: _finalAt, identityGuards: _guards, ...part } = game;
  return part;
}

/** @param {string} name */
export const isGamePart = (name) => name.startsWith(nameGamePart(""));

// A feed whose read failed this update may still stand in with an answer kept from before, which
// the merge doesn't take as fresh.
/**
 * Whether each of a snapshot's feeds answered this update.
 * @param {{ missing: string[], failures?: Record<string, string> }} snapshot
 */
export function readFeedFreshness({ missing, failures = {} }) {
  const missed = new Set(missing);
  return (/** @type {string} */ feed) => !missed.has(feed) && !(feed in failures);
}

/** @param {any[]} games */
export const listGameParts = (games) =>
  Object.fromEntries(games.map((game) => [nameGamePart(game.id), readGamePart(game)]));

/** @param {Record<string, any>} parts */
const listPartGames = (parts) =>
  Object.entries(parts)
    .filter(([name]) => isGamePart(name))
    .map(([, game]) => game)
    .sort(compareStarts);

// A game's end is the time ESPN logged its last play, once the snapshot has it. Until then it's
// when the Worker, checking while the game is live, first finds it final. A game found final
// without being seen live has no end.
/**
 * @param {any} game
 * @param {any} saved
 * @param {string} asOf
 */
const readEnd = (game, saved, asOf) =>
  game.end ?? saved?.end ?? (saved?.state === "live" ? asOf : null);

// When the Worker first found a game final, for a game it had saved before then. Unlike its end,
// which ESPN's last play can set earlier than another final's, it only moves forward, so a page
// can tell a final it hasn't listed from one it has.
/**
 * @param {any} saved
 * @param {string} asOf
 */
const readFinalAt = (saved, asOf) =>
  saved?.finalAt ?? (saved && saved.state !== "final" ? asOf : null);

/**
 * A final with what `readTimes` adds to it from its saved copy.
 * @param {any} game
 * @param {(game: any) => object} readTimes
 */
const addToFinal = (game, readTimes) =>
  game.state === "final" ? { ...game, ...readTimes(game) } : game;

/**
 * @param {Map<string, any>} savedById
 * @param {string} asOf
 */
const addEndTime = (savedById, asOf) => (/** @type {any} */ game) =>
  addToFinal(game, () => {
    const end = readEnd(game, savedById.get(game.id), asOf);
    return end ? { end } : {};
  });

/**
 * @param {Map<string, any>} savedById
 * @param {string} asOf
 */
const addFinalTime = (savedById, asOf) => (/** @type {any} */ game) =>
  addToFinal(game, () => {
    const finalAt = readFinalAt(savedById.get(game.id), asOf);
    return finalAt ? { finalAt } : {};
  });

/**
 * The document with `fields` set, and its update time moved only when one changed.
 * @param {any} doc
 * @param {Record<string, unknown>} fields each field's value, undefined to leave it out
 * @param {string} asOf
 */
function writeFields(doc, fields, asOf) {
  const next = { ...doc };
  for (const [field, value] of Object.entries(fields)) {
    if (value === undefined) delete next[field];
    else next[field] = value;
  }
  const { updatedAt: _next, ...nextFields } = next;
  const { updatedAt: _saved, ...savedFields } = doc;
  return isSameJson(nextFields, savedFields) ? next : { ...next, updatedAt: asOf };
}

const RECORD_FIELDS = ["version", "series", "standings"];

// The record's leading scorers are a league's player job's, saved with every player's averages, so
// an update leaves them as they are.
/** @param {any} doc */
function readRecordParts(doc) {
  if (!doc) return {};
  const fields = Object.fromEntries(
    RECORD_FIELDS.filter((field) => doc[field] !== undefined).map((field) => [field, doc[field]]),
  );
  return {
    ...fields,
    ...(doc.nearestGames && { nearest: doc.nearestGames.map((game) => game.id) }),
    ...listGameParts([...(doc.nearestGames ?? []), ...(doc.games ?? [])]),
  };
}

/**
 * @param {number} season
 * @param {string} asOf
 */
const writeRecordParts = (season, asOf) => (/** @type {any} */ saved, parts) => {
  const doc = saved ?? { year: season };
  const savedById = mapById([...(doc.nearestGames ?? []), ...(doc.games ?? [])]);
  const games = listPartGames(parts).map(addEndTime(savedById, asOf));
  const byId = mapById(games);
  const playoffGames = games
    .filter((game) => game.round !== null)
    .map(addFinalTime(mapById(doc.games), asOf));
  const holdsGames = games.length > 0 || doc.games !== undefined;
  return writeFields(
    doc,
    {
      ...Object.fromEntries(RECORD_FIELDS.map((field) => [field, parts[field]])),
      games: holdsGames ? playoffGames : undefined,
      nearestGames: parts.nearest?.map((id) => byId.get(id)).filter(Boolean),
    },
    asOf,
  );
};

/** @param {any} doc */
const readScheduleParts = (doc) =>
  doc
    ? {
        ...(doc.version !== undefined && { version: doc.version }),
        ...listGameParts(doc.games ?? []),
      }
    : {};

/**
 * @param {number} season
 * @param {string} asOf
 */
const writeScheduleParts = (season, asOf) => (/** @type {any} */ saved, parts) =>
  writeFields(
    saved ?? {},
    { version: parts.version, year: season, games: listPartGames(parts) },
    asOf,
  );

/** @param {any[] | null | undefined} series */
const countSeriesWins = (series) =>
  (series ?? []).reduce(
    (total, record) => total + (record.top?.wins ?? 0) + (record.bottom?.wins ?? 0),
    0,
  );

/**
 * How far along a part is: a game by its state, the series by their wins, and the standings by
 * their games played.
 * @param {string} name
 * @param {any} value
 */
function readProgress(name, value) {
  if (isGamePart(name)) return STATE_ORDER[value.state];
  if (name === "series") return countSeriesWins(value);
  if (name === "standings") return countGamesPlayed(value);
  return 0;
}

/** @param {string} name */
const readPartGameId = (name) => name.slice(nameGamePart("").length);

/**
 * How the store merges a league's season documents, its own source first.
 * @param {string} native the league's own source
 * @returns {import("./source-merge.js").MergeRules}
 */
export const createMergeRules = (native) => ({
  order: listSourceOrder(native),
  readProgress,
  isSettled: (name, value) => isGamePart(name) && /** @type {any} */ (value).state === "final",
  listPartEntities: (name) =>
    isGamePart(name) ? [{ type: "game", id: readPartGameId(name) }] : [],
});

/** @typedef {import("./identity-migration.js").RecordIds} RecordIds */

/**
 * A part's name once its game takes another ID.
 * @param {string} name
 * @param {RecordIds} ids
 */
const renamePart = (name, ids) =>
  isGamePart(name) ? nameGamePart(/** @type {string} */ (ids.game(readPartGameId(name)))) : name;

/** How the season's record reads part by part, as its records take other IDs. */
export const SEASON_RECORD_PARTS = { readParts: readRecordParts, renamePart };

/** How the season's schedule reads part by part, as its records take other IDs. */
export const SEASON_SCHEDULE_PARTS = { readParts: readScheduleParts, renamePart };

/** @param {RecordIds} ids */
const renameGame = (ids) => (/** @type {any} */ game) => ({ ...game, id: ids.game(game.id) });

/**
 * Games under the IDs they take, in the order the merge writes them, which breaks a tie between
 * starts by ID.
 * @param {any[]} games
 * @param {RecordIds} ids
 */
const renameSortedGames = (games, ids) => games.map(renameGame(ids)).sort(compareStarts);

/**
 * The season's record with each game it names under the ID it takes.
 * @param {any} record
 * @param {RecordIds} ids
 */
export const renameRecordGames = (record, ids) => ({
  ...record,
  ...(record.games && { games: renameSortedGames(record.games, ids) }),
  ...(record.nearestGames && { nearestGames: record.nearestGames.map(renameGame(ids)) }),
  ...(record.series && {
    series: record.series.map((/** @type {any} */ series) =>
      series.nextGame ? { ...series, nextGame: renameGame(ids)(series.nextGame) } : series,
    ),
  }),
});

/**
 * The season's schedule with each game under the ID it takes.
 * @param {any} schedule
 * @param {RecordIds} ids
 */
export const renameScheduleGames = (schedule, ids) => ({
  ...schedule,
  ...(schedule.games && { games: renameSortedGames(schedule.games, ids) }),
});

/**
 * @typedef {object} SeasonMerge
 * @property {number} season
 * @property {string} asOf
 * @property {import("./source-merge.js").MergeRules} rules
 * @property {any[]} answers each source's answer for the document
 */

/**
 * Saves the season's record from the sources that answered.
 * @param {any} docs
 * @param {SeasonMerge} merge
 */
export const mergeSeasonRecord = (docs, { season, asOf, rules, answers }) =>
  docs.merge(nameSeasonPath(season), {
    at: asOf,
    answers,
    rules,
    readParts: readRecordParts,
    writeParts: writeRecordParts(season, asOf),
  });

/**
 * Saves the season's schedule from the sources that answered.
 * @param {any} docs
 * @param {SeasonMerge} merge
 */
export const mergeSeasonSchedule = (docs, { season, asOf, rules, answers }) =>
  docs.merge(nameSchedulePath(season), {
    at: asOf,
    answers,
    rules,
    readParts: readScheduleParts,
    writeParts: writeScheduleParts(season, asOf),
  });
