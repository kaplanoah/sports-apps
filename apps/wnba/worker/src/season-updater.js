import { isSameJson } from "#shared/compare.js";
import { isToBePlayed, mapById } from "#shared/nearest-games.js";
import { listTimedReminderGames } from "#shared/reminder-games.js";
import { nameTeam } from "../../page/js/series.js";
import { TEAMS } from "../../page/js/teams.js";
import { describeResult, describeWin, isPlayoffFinal } from "../../page/js/win-text.js";
import {
  capNotifications,
  describeAsNotification,
} from "../../../../shared/worker/notifications.js";
import { isTimedToCome } from "../../../../shared/worker/basketball-season.js";
import { readFeedFreshness } from "../../../../shared/worker/basketball-documents.js";
import { nameMeetingsKey } from "./adapters/preview.js";
import { wnba } from "./espn-season.js";

// Keeps the current season's saved data up to date from ESPN, whether or not a page is open, and
// says which finished games are news. `docs` reads and writes the store's documents: read(key),
// write(key, doc), and merge(key, merge), which saves each part from the source that answered.

// A game found finished long after it ended, as after a gap in updates, isn't news.
const RECENT_MS = 12 * 60 * 60 * 1000;

// A month that didn't answer leaves the season's games, and so its meetings, as saved.
/** @param {any} docs @param {any} snapshot */
export async function saveSnapshot(docs, snapshot) {
  await wnba.saveSnapshot(docs, snapshot);
  if (!snapshot.missing.includes("months")) await saveMeetings(docs, snapshot);
}

// Each upcoming game's meetings, which its sheet reads through the Worker, kept for each pair of
// teams.
/** @param {any} docs @param {{ meetings?: any[] }} snapshot */
async function saveMeetings(docs, snapshot) {
  for (const pair of snapshot.meetings ?? []) {
    const key = nameMeetingsKey(pair.season, pair.teams);
    if (!isSameJson(await docs.read(key), pair)) await docs.write(key, pair);
  }
}

// A reminder's game and its start come from this read alone, so every month and today's
// scoreboard must have answered it.
/** @param {{ missing: string[], failures?: Record<string, string> }} snapshot */
const isReminderRead = (snapshot) => {
  const isFresh = readFeedFreshness(snapshot);
  return isFresh("months") && isFresh("days");
};

/** @param {any} game @param {Map<string, any>} seriesById */
const isConfirmedReminderGame = (game, seriesById) =>
  isTimedToCome(game) && isToBePlayed(game, seriesById) && !game.isIfNeeded;

/**
 * The playoff games the store reminds of, or null when the read can't confirm them.
 * @param {any} snapshot
 */
export function listReminderGames(snapshot) {
  if (!isReminderRead(snapshot)) return null;
  const series = mapById(snapshot.series);
  return listTimedReminderGames(
    snapshot.games.filter((/** @type {any} */ game) => isConfirmedReminderGame(game, series)),
    snapshot.season,
    (game) => ({ away: TEAMS[game.away.team]?.name, home: TEAMS[game.home.team]?.name }),
  );
}

// A playoff final reads as the Updates box says it, and any other final as its result.
/** @param {any} game @param {any[]} games */
function describeFinal(game, games) {
  const markup = isPlayoffFinal(game)
    ? describeWin(game, games, nameTeam)
    : describeResult(game, nameTeam);
  return describeAsNotification(markup, `final:${game.id}`);
}

/** @param {any} game */
const isFinalGame = (game) => game?.state === "final";

/**
 * A notification for each game that finished since the last update, worded as the Updates box
 * words it.
 * @param {{ before: any, after: any, now: number }} change the saved season before and after
 */
export function listNotifications({ before, after, now }) {
  const wasFinal = new Set(
    (before?.games ?? []).filter(isFinalGame).map((/** @type {any} */ game) => game.id),
  );
  /** @type {any[]} */
  const games = after?.games ?? [];
  const messages = games
    .filter((game) => isFinalGame(game) && !wasFinal.has(game.id))
    .filter((game) => Date.parse(game.start) >= now - RECENT_MS)
    .map((game) => describeFinal(game, games));
  return capNotifications(messages, (count) => `${count} more final scores`);
}
