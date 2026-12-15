import { isSameJson } from "#shared/compare.js";
import { readEasternDay } from "#shared/days.js";
import { nameScheduleKey } from "../../page/js/snapshot.js";
import { hasPlayedGames, nameTeam } from "../../page/js/series.js";
import { describeResult, describeWin, isPlayoffFinal } from "../../page/js/win-text.js";
import {
  capNotifications,
  describeAsNotification,
} from "../../../../shared/worker/notifications.js";
import { ESPN_VENDOR } from "../../../../shared/worker/espn-adapter.js";
import { listSourceOrder } from "../../../../shared/worker/source-merge.js";
import { nameGamePart, STATE_ORDER } from "./adapters/espn-season.js";
import { nameMeetingsKey } from "./adapters/preview.js";
import { describeFailures } from "./snapshot.js";
import { nameSeasonKey } from "./store-docs.js";

// Keeps the current season's saved data up to date from the league, and from ESPN while the
// league's feeds don't answer, whether or not a page is open, and says which finished games and
// series are news. `docs` reads and writes the store's documents: read(key), write(key, doc), and
// merge(key, merge), which saves each part from the best source that answered for it.

// A game or series found finished long after it ended, as after a gap in updates, isn't news.
const RECENT_MS = 12 * 60 * 60 * 1000;

// A season is current once the league releases its schedule, which can come before the new year,
// or once its standings have games played, should the schedule not answer. Until then the last
// one's stays current, its bracket and all.
const isSeasonReleased = (snapshot) => snapshot.listsSeason || hasPlayedGames(snapshot.standings);

export async function loadCurrentSnapshot(loadSnapshot, now) {
  const { year } = readEasternDay(now);
  const thisYear = await loadSnapshot(year);
  if (thisYear.listsNextSeason) return loadSnapshot(year + 1);
  return isSeasonReleased(thisYear) ? thisYear : loadSnapshot(year - 1);
}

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

/** @param {any[] | undefined} games */
const mapById = (games) => new Map((games ?? []).map((game) => [game.id, game]));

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

// What the store adds to a game as it saves it isn't any source's, and association guards belong
// to internal reminder facts, never page-facing game documents.
/** @param {any} game */
function readGamePart(game) {
  const { finalAt: _finalAt, identityGuards: _guards, ...part } = game;
  return part;
}

/** @param {any[]} games */
const listGameParts = (games) =>
  Object.fromEntries(games.map((game) => [nameGamePart(game.id), readGamePart(game)]));

/** @param {string} name */
const isGamePart = (name) => name.startsWith(nameGamePart(""));

/** @param {any} first @param {any} second */
const compareStarts = (first, second) =>
  Date.parse(first.start) - Date.parse(second.start) || first.id.localeCompare(second.id);

/** @param {Record<string, any>} parts */
const listPartGames = (parts) =>
  Object.entries(parts)
    .filter(([name]) => isGamePart(name))
    .map(([, game]) => game)
    .sort(compareStarts);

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

// The record's games are its playoff games and each team's nearest ones, each game one part the
// two lists share. The record's leading scorers are the player job's, saved with every player's
// averages (player-updater.js), so an update leaves them as they are.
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
  const hasGames = playoffGames.length > 0 || doc.games !== undefined;
  return writeFields(
    doc,
    {
      ...Object.fromEntries(RECORD_FIELDS.map((field) => [field, parts[field]])),
      games: hasGames ? playoffGames : undefined,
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

/** @param {any[] | null | undefined} standings */
const countGamesPlayed = (standings) =>
  (standings ?? []).reduce((total, row) => total + row.wins + row.losses, 0);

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

/** @type {import("../../../../shared/worker/source-merge.js").MergeRules} */
const MERGE_RULES = {
  order: listSourceOrder("wnba"),
  readProgress,
  isSettled: (name, value) => isGamePart(name) && /** @type {any} */ (value).state === "final",
  listPartEntities: (name) =>
    isGamePart(name) ? [{ type: "game", id: name.slice(nameGamePart("").length) }] : [],
};

const [LEAGUE] = MERGE_RULES.order;

// The league's schedule holds one season at a time, so once it lists the next season's games, the
// season before has no games in it and keeps the ones it saved. A feed whose read failed this
// update may still stand in with an answer kept from before, which the merge doesn't take as fresh.
/** @param {{ missing: string[], failures?: Record<string, string>, standIn?: string | null, hasNoScoreboardGame?: boolean, listsSeason: boolean }} snapshot */
function readGameFeeds(snapshot) {
  const missing = new Set(snapshot.missing);
  const failures = snapshot.failures ?? {};
  /** @param {string} feed */
  const isFresh = (feed) => !missing.has(feed) && !(feed in failures);
  const isStandIn = missing.has("scoreboard") && !!snapshot.standIn;
  const listsGames = !missing.has("schedule") && snapshot.listsSeason;
  const isScheduleFresh = listsGames && isFresh("schedule");
  const hasFreshScores =
    isFresh("scoreboard") || (isScheduleFresh && (isStandIn || !!snapshot.hasNoScoreboardGame));
  return {
    isFresh,
    isStandIn,
    hasGames: listsGames && hasFreshScores,
    isComplete: isScheduleFresh && hasFreshScores,
  };
}

// The games need both of their feeds: the schedule alone can be behind on today's, and the
// scoreboard alone has only today's, unless ESPN stood in for the scoreboard, or the scoreboard
// has no game to score (`isScoreboardGame` in adapters/wnba.js). A kept schedule lists the games
// the scoreboard scores, but never takes one away. Series counted from games ESPN may lack wait
// for the bracket.
/** @param {any} snapshot */
function describeLeagueRecord(snapshot) {
  const { isFresh, isStandIn, hasGames, isComplete } = readGameFeeds(snapshot);
  /** @type {Record<string, boolean>} */
  const answered = {
    version: true,
    nearest: hasGames,
    series: isFresh("bracket") || (hasGames && !isStandIn),
    standings: isFresh("standings"),
  };
  return {
    source: LEAGUE,
    parts: {
      version: snapshot.version,
      ...(hasGames && {
        nearest: snapshot.nearestGames.map((game) => game.id),
        ...listGameParts([...snapshot.nearestGames, ...snapshot.games]),
      }),
      ...(answered.series && { series: snapshot.series }),
      ...(answered.standings && { standings: snapshot.standings }),
    },
    isCompleteFor: (/** @type {string} */ name) => (isGamePart(name) ? isComplete : answered[name]),
  };
}

/** @param {any} snapshot */
function describeLeagueSchedule(snapshot) {
  const { hasGames, isComplete } = readGameFeeds(snapshot);
  return {
    source: LEAGUE,
    parts: hasGames ? { version: snapshot.version, ...listGameParts(snapshot.schedule) } : {},
    isCompleteFor: () => isComplete,
  };
}

/**
 * ESPN's answer for one of the season's documents, while the league's feeds don't all answer.
 * @param {any} snapshot
 * @param {"recordParts" | "scheduleParts"} field
 */
const listEspnAnswers = (snapshot, field) =>
  snapshot.espn
    ? [{ source: ESPN_VENDOR, parts: snapshot.espn[field], guards: snapshot.espn.guards }]
    : [];

// A feed that didn't answer leaves what it feeds as it was, unless ESPN answers for it.
export async function saveSnapshot(docs, snapshot) {
  await saveSeason(docs, snapshot);
  await saveSchedule(docs, snapshot);
  if (!snapshot.missing.includes("schedule")) await saveMeetings(docs, snapshot);
}

/** @param {any} docs @param {any} snapshot */
const saveSeason = (docs, snapshot) =>
  docs.merge(nameSeasonKey(snapshot.season), {
    at: snapshot.asOf,
    answers: [describeLeagueRecord(snapshot), ...listEspnAnswers(snapshot, "recordParts")],
    rules: MERGE_RULES,
    readParts: readRecordParts,
    writeParts: writeRecordParts(snapshot.season, snapshot.asOf),
  });

/** @param {any} docs @param {any} snapshot */
const saveSchedule = (docs, snapshot) =>
  docs.merge(nameScheduleKey(snapshot.season), {
    at: snapshot.asOf,
    answers: [describeLeagueSchedule(snapshot), ...listEspnAnswers(snapshot, "scheduleParts")],
    rules: MERGE_RULES,
    readParts: readScheduleParts,
    writeParts: writeScheduleParts(snapshot.season, snapshot.asOf),
  });

// Each upcoming game's meetings, which its sheet reads through the Worker, kept for each pair of
// teams.
async function saveMeetings(docs, snapshot) {
  for (const pair of snapshot.meetings ?? []) {
    const key = nameMeetingsKey(pair.season, pair.teams);
    if (!isSameJson(await docs.read(key), pair)) await docs.write(key, pair);
  }
}

export const readUpdates = (docs, year) => docs.read(nameSeasonKey(year));

export const readSchedule = (docs, year) => docs.read(nameScheduleKey(year));

const SEASON_FEEDS = ["bracket", "standings"];

// A feed with nothing to send is idle, which the league may not send at all: the scoreboard before
// a game is due, and the bracket and standings once the schedule lists a season none of whose
// games has started.
/**
 * @param {{ hasScoreDue: boolean, isBeforeSeason?: boolean }} snapshot
 * @param {string} feed
 */
const isIdleFeed = (snapshot, feed) =>
  feed === "scoreboard"
    ? !snapshot.hasScoreDue
    : SEASON_FEEDS.includes(feed) && !!snapshot.isBeforeSeason;

// The page doesn't warn of an idle feed, nor of the scoreboard while ESPN covers it, before ESPN's
// scores stand in for a game it has started.
export function describeSnapshotStatus(snapshot) {
  const missing = snapshot.missing || [];
  return {
    error: missing.length ? "wnba_feeds_missing" : "",
    detail: missing.join(", "),
    idle: missing.filter((feed) => isIdleFeed(snapshot, feed)).join(", "),
    standIn: snapshot.standIn || snapshot.scoreboardCover || "",
    reasons: describeFailures(snapshot.failures ?? {}),
  };
}

export const STATUS_FIELDS = { idle: "", standIn: "", reasons: "" };

// An idle feed's failure, like the scoreboard's in the offseason, is no reason to look.
/**
 * Why each feed that failed while a snapshot was read did, but for an idle one.
 * @param {{ failures?: Record<string, string>, hasScoreDue: boolean, isBeforeSeason?: boolean }} snapshot
 * @returns {Record<string, string>}
 */
export const listFeedFailures = (snapshot) =>
  Object.fromEntries(
    Object.entries(snapshot.failures ?? {}).filter(([feed]) => !isIdleFeed(snapshot, feed)),
  );

// A playoff final reads as the Updates box says it, and any other final as its result.
function describeFinal(game, games) {
  const markup = isPlayoffFinal(game)
    ? describeWin(game, games, nameTeam)
    : describeResult(game, nameTeam);
  return describeAsNotification(markup, `final:${game.id}`);
}

const isFinalGame = (game) => game?.state === "final";

/**
 * A notification for each game that finished since the last update, worded as the Updates box
 * words it.
 * @param {{ before: any, after: any, now: number }} change the saved season before and after
 */
export function listNotifications({ before, after, now }) {
  const wasFinal = new Set((before?.games ?? []).filter(isFinalGame).map((game) => game.id));
  const games = after?.games ?? [];
  const messages = games
    .filter((game) => isFinalGame(game) && !wasFinal.has(game.id))
    .filter((game) => Date.parse(game.start) >= now - RECENT_MS)
    .map((game) => describeFinal(game, games));
  return capNotifications(messages, (count) => `${count} more final scores`);
}
