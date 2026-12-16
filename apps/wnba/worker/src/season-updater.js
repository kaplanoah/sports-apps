import { isSameJson } from "#shared/compare.js";
import { readEasternDay } from "#shared/days.js";
import { hasPlayedGames, nameTeam } from "../../page/js/series.js";
import { describeResult, describeWin, isPlayoffFinal } from "../../page/js/win-text.js";
import {
  capNotifications,
  describeAsNotification,
} from "../../../../shared/worker/notifications.js";
import { ESPN_VENDOR } from "../../../../shared/worker/espn-adapter.js";
import { nameMeetingsKey } from "./adapters/preview.js";
import { describeFailures } from "./snapshot.js";
import {
  createMergeRules,
  isGamePart,
  listGameParts,
  mergeSeasonRecord,
  mergeSeasonSchedule,
} from "../../../../shared/worker/basketball-documents.js";
import { nameSchedulePath, nameSeasonPath } from "../../../../shared/page/store-path.js";

// Keeps the current season's saved data up to date from the league, and from ESPN while the
// league's feeds don't answer or are behind on a game, whether or not a page is open, and says
// which finished games and series are news. `docs` reads and writes the store's documents:
// read(key), write(key, doc), and merge(key, merge), which saves each part from the best source
// that answered for it.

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

const MERGE_RULES = createMergeRules("wnba");

const [LEAGUE] = MERGE_RULES.order;

// The league's schedule holds one season at a time, so once it lists the next season's games, the
// season before has no games in it and keeps the ones it saved. A feed whose read failed this
// update may still stand in with an answer kept from before, which the merge doesn't take as fresh.
// The schedule alone can be behind on a game whose score is due, and the scoreboard alone has only
// today's, so a game the league's feeds may be behind on (`behindGames` in adapters/wnba.js) is
// left to ESPN's answer, or stays as saved. A kept schedule lists the games the scoreboard scores,
// but never takes one away.
/** @param {{ missing: string[], failures?: Record<string, string>, behindGames: string[], listsSeason: boolean }} snapshot */
function readGameFeeds(snapshot) {
  const missing = new Set(snapshot.missing);
  const failures = snapshot.failures ?? {};
  /** @param {string} feed */
  const isFresh = (feed) => !missing.has(feed) && !(feed in failures);
  const isScheduleFresh = isFresh("schedule") && snapshot.listsSeason;
  const listsGames =
    !missing.has("schedule") &&
    snapshot.listsSeason &&
    (isFresh("scoreboard") || isFresh("schedule"));
  const behind = new Set(snapshot.behindGames);
  const isNoneBehind = behind.size === 0;
  const hasEveryGame = listsGames && isNoneBehind;
  return {
    isFresh,
    listsGames,
    isAnswered: (/** @type {{ id: string }} */ game) => listsGames && !behind.has(game.id),
    isNoneBehind,
    hasEveryGame,
    isComplete: isScheduleFresh && hasEveryGame,
  };
}

// Which games are each team's nearest needs every game, and the bracket trails a final by minutes,
// so a game the feeds may be behind on leaves both to ESPN's answer: the league's series could then
// hold as many wins as were saved and still miss the one ESPN's final gives. For the same reason
// the bracket answers for the series alone only while no score is due.
/** @param {any} snapshot */
function describeLeagueRecord(snapshot) {
  const { isFresh, listsGames, isAnswered, isNoneBehind, hasEveryGame, isComplete } =
    readGameFeeds(snapshot);
  /** @type {Record<string, boolean>} */
  const answered = {
    version: true,
    nearest: hasEveryGame,
    series: isNoneBehind && (listsGames || (isFresh("bracket") && !snapshot.hasScoreDue)),
    standings: isFresh("standings"),
  };
  return {
    source: LEAGUE,
    parts: {
      version: snapshot.version,
      ...(answered.nearest && { nearest: snapshot.nearestGames.map((game) => game.id) }),
      ...listGameParts([...snapshot.nearestGames, ...snapshot.games].filter(isAnswered)),
      ...(answered.series && { series: snapshot.series }),
      ...(answered.standings && { standings: snapshot.standings }),
    },
    isCompleteFor: (/** @type {string} */ name) => (isGamePart(name) ? isComplete : answered[name]),
  };
}

/** @param {any} snapshot */
function describeLeagueSchedule(snapshot) {
  const { listsGames, isAnswered, isComplete } = readGameFeeds(snapshot);
  return {
    source: LEAGUE,
    parts: listsGames
      ? { version: snapshot.version, ...listGameParts(snapshot.schedule.filter(isAnswered)) }
      : {},
    isCompleteFor: () => isComplete,
  };
}

/**
 * ESPN's answer for one of the season's documents, while the league's feeds don't all answer or
 * are behind on a game.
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
  mergeSeasonRecord(docs, {
    season: snapshot.season,
    asOf: snapshot.asOf,
    rules: MERGE_RULES,
    answers: [describeLeagueRecord(snapshot), ...listEspnAnswers(snapshot, "recordParts")],
  });

/** @param {any} docs @param {any} snapshot */
const saveSchedule = (docs, snapshot) =>
  mergeSeasonSchedule(docs, {
    season: snapshot.season,
    asOf: snapshot.asOf,
    rules: MERGE_RULES,
    answers: [describeLeagueSchedule(snapshot), ...listEspnAnswers(snapshot, "scheduleParts")],
  });

// Each upcoming game's meetings, which its sheet reads through the Worker, kept for each pair of
// teams.
async function saveMeetings(docs, snapshot) {
  for (const pair of snapshot.meetings ?? []) {
    const key = nameMeetingsKey(pair.season, pair.teams);
    if (!isSameJson(await docs.read(key), pair)) await docs.write(key, pair);
  }
}

export const readUpdates = (docs, year) => docs.read(nameSeasonPath(year));

export const readSchedule = (docs, year) => docs.read(nameSchedulePath(year));

const SEASON_FEEDS = ["bracket", "standings", "espnStandings"];

// A feed with nothing to send is idle, which the league may not send at all: the scoreboard before
// a game is due, and the bracket and standings, the league's and ESPN's, once the schedule lists a
// season none of whose games has started.
/**
 * @param {{ hasScoreDue: boolean, isBeforeSeason?: boolean }} snapshot
 * @param {string} feed
 */
const isIdleFeed = (snapshot, feed) =>
  feed === "scoreboard"
    ? !snapshot.hasScoreDue
    : SEASON_FEEDS.includes(feed) && !!snapshot.isBeforeSeason;

// The page doesn't warn of an idle feed, nor of the scoreboard while ESPN covers it.
export function describeSnapshotStatus(snapshot) {
  const missing = snapshot.missing || [];
  return {
    error: missing.length ? "wnba_feeds_missing" : "",
    detail: missing.join(", "),
    idle: missing.filter((feed) => isIdleFeed(snapshot, feed)).join(", "),
    standIn: snapshot.scoreboardCover || "",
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
