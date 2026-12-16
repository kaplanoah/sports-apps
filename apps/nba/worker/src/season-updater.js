import { readEasternDay } from "#shared/days.js";
import { ESPN_VENDOR } from "../../../../shared/worker/espn-adapter.js";
import {
  createMergeRules,
  isGamePart,
  listGameParts,
  mergeSeasonRecord,
  mergeSeasonSchedule,
} from "../../../../shared/worker/basketball-documents.js";
import { nameSeasonPath } from "../../../../shared/page/store-path.js";
import { describeFailures } from "./snapshot.js";

// Keeps the current season's saved data up to date from ESPN, whether or not a page is open.
// `docs` reads and writes the store's documents: read(key), write(key, doc), and merge(key, merge),
// which saves each part from the best source that answered for it.

// A season starts in the fall and is named by the year it starts, so for most of a year the
// season under way started the year before. A new season is current once ESPN lists its games,
// which it does once the league releases its schedule, months before it starts.
/**
 * @param {(season: number) => Promise<any>} loadSnapshot
 * @param {number} now
 */
export async function loadCurrentSnapshot(loadSnapshot, now) {
  const { year } = readEasternDay(now);
  const thisYear = await loadSnapshot(year);
  if (thisYear.listsSeason) return thisYear;
  const lastYear = await loadSnapshot(year - 1);
  if (lastYear.listsSeason) return lastYear;
  throw new Error(`ESPN lists no games of the ${year - 1} or ${year} season`);
}

const MERGE_RULES = createMergeRules(ESPN_VENDOR);

// ESPN is the NBA's only source, so a read that failed leaves what it feeds as saved. A month
// whose read failed may still stand in with an answer kept from before, which can't take a game
// away. The series and each team's nearest games need every game.
/** @param {{ missing: string[], failures?: Record<string, string> }} snapshot */
function readFreshFeeds(snapshot) {
  const missing = new Set(snapshot.missing);
  const failures = snapshot.failures ?? {};
  /** @param {string} feed */
  const isFresh = (feed) => !missing.has(feed) && !(feed in failures);
  return { hasEveryGame: isFresh("months"), hasStandings: isFresh("standings") };
}

/** @param {any} snapshot */
function describeRecord(snapshot) {
  const { hasEveryGame, hasStandings } = readFreshFeeds(snapshot);
  /** @type {Record<string, boolean>} */
  const answered = {
    version: true,
    nearest: hasEveryGame,
    series: hasEveryGame,
    standings: hasStandings,
  };
  return {
    source: ESPN_VENDOR,
    parts: {
      version: snapshot.version,
      ...(hasEveryGame && { nearest: snapshot.nearestGames.map((game) => game.id) }),
      ...listGameParts([...snapshot.nearestGames, ...snapshot.games]),
      ...(hasEveryGame && { series: snapshot.series }),
      ...(hasStandings && { standings: snapshot.standings }),
    },
    isCompleteFor: (/** @type {string} */ name) =>
      isGamePart(name) ? hasEveryGame : answered[name],
  };
}

/** @param {any} snapshot */
function describeSchedule(snapshot) {
  const { hasEveryGame } = readFreshFeeds(snapshot);
  return {
    source: ESPN_VENDOR,
    parts: { version: snapshot.version, ...listGameParts(snapshot.schedule) },
    isCompleteFor: () => hasEveryGame,
  };
}

/** @param {any} docs @param {any} snapshot */
export async function saveSnapshot(docs, snapshot) {
  const merge = { season: snapshot.season, asOf: snapshot.asOf, rules: MERGE_RULES };
  await mergeSeasonRecord(docs, { ...merge, answers: [describeRecord(snapshot)] });
  await mergeSeasonSchedule(docs, { ...merge, answers: [describeSchedule(snapshot)] });
}

/** @param {any} docs @param {number} year */
export const readUpdates = (docs, year) => docs.read(nameSeasonPath(year));

/** @param {{ missing?: string[], failures?: Record<string, string> }} snapshot */
export function describeSnapshotStatus(snapshot) {
  const missing = snapshot.missing ?? [];
  return {
    error: missing.length ? "nba_feeds_missing" : "",
    detail: missing.join(", "),
    reasons: describeFailures(snapshot.failures ?? {}),
  };
}

export const STATUS_FIELDS = { reasons: "" };

// The NBA has no page to tell anyone of its finals.
export const listNotifications = () => [];
