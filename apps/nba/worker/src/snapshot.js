// Reads the NBA's season from ESPN for the store, and reads moments apart share one trip to it.
import * as NbaSnapshot from "./adapters/nba.js";
import * as EspnSeason from "./adapters/espn-season.js";
import { identityPolicy } from "./identity-policy.js";
import { createFeedKeeper, createMemoryStorage } from "../../../../shared/worker/feed-keeper.js";
import {
  createFeedReadStatus,
  describeFeedFailures,
} from "../../../../shared/worker/feed-failures.js";
import {
  ESPN_VENDOR,
  fetchEspnJson,
  formatEspnDay,
} from "../../../../shared/worker/espn-adapter.js";
import { createEspnMonthReader } from "../../../../shared/worker/espn-months.js";
import { trimEspnStandings } from "../../../../shared/worker/espn-standings.js";
import { describeError } from "../../../../shared/worker/responses.js";
import { createReusedLoader } from "../../../../shared/worker/upstream.js";
import { nameSeasonPath } from "../../../../shared/page/store-path.js";

const ESPN_HEADERS = { accept: "application/json", "user-agent": "nba-page/1.0" };
// ESPN's scoreboards are the only word on a game under way, so each update reads fresh ones.
const LIVE_CACHE_SECONDS = 5;
// No longer than the wait between updates in a game's closing stretch, so each one reads ESPN.
const SNAPSHOT_REUSE_MS = 5000;
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
// The standings change as games end, and ESPN's can lag a game's end.
const STANDINGS_FEEDS = { standings: { maxAgeMs: HOUR_MS, changesWithGames: true } };
const FAILURE_ORDER = ["months", "days", "standings"];

/**
 * Why each of ESPN's reads that didn't answer failed.
 * @param {Record<string, string>} failures
 */
export const describeFailures = (failures) => describeFeedFailures(failures, FAILURE_ORDER);

/** @param {any} answer */
function validateScoreboard(answer) {
  if (!Array.isArray(answer?.events)) throw new Error("ESPN's scoreboard listed no events");
  return answer;
}

/** @param {any} answer @param {number} season */
function validateStandings(answer, season) {
  if (!EspnSeason.isSeasonStandings(answer, season))
    throw new Error(`ESPN's standings weren't of the ${season} season`);
}

/** @param {any[]} days ESPN's day scoreboards */
const countFinals = (days) =>
  EspnSeason.listNbaGames([], days).games.filter((game) => game.state === "final").length;

/**
 * Notes why a read failed under its name, leaving it with no answer.
 * @param {ReturnType<typeof createFeedReadStatus>} status
 * @param {string} name
 */
const noteFailedRead = (status, name) => (/** @type {unknown} */ error) => {
  status.noteFailure(name)(describeError(error));
  return null;
};

/**
 * @param {object} [options]
 * @param {(input: string, init: object) => Promise<Response>} [options.fetchImpl]
 * @param {() => number} [options.now]
 * @param {import("../../../../shared/worker/feed-keeper.js").FeedStorage} [options.storage]
 * @param {import("../../../../shared/worker/store-reads.js").ReadDoc} [options.readDoc]
 * @param {any} [options.identityLookup] the store's identity lookup, which names ESPN's games
 */
export function createSnapshotLoader({
  fetchImpl = (input, init) => fetch(input, init),
  now = () => Date.now(),
  storage = createMemoryStorage(),
  readDoc = async () => null,
  identityLookup = null,
} = {}) {
  const standingsFeeds = createFeedKeeper({ feeds: STANDINGS_FEEDS, now, storage });
  /** @type {Map<string, string>} the store's id for each of ESPN's games, by ESPN's */
  const gameIds = new Map();

  /** @param {string} url */
  const fetchEspn = (url) => fetchEspnJson(fetchImpl, url, LIVE_CACHE_SECONDS, ESPN_HEADERS);

  const monthReader = createEspnMonthReader({
    fetchMonth: async (month) =>
      validateScoreboard(await fetchEspn(EspnSeason.nameMonthRequest(month))),
    now,
    storage,
  });

  /** @param {number} season @param {ReturnType<typeof createFeedReadStatus>} status */
  async function readMonths(season, status) {
    const { answers, failure } = await monthReader.readMonths(
      EspnSeason.listSeasonMonths(season),
      false,
    );
    if (failure) status.noteFailure("months")(failure);
    if (!answers.some(Boolean))
      throw new Error(`None of ESPN's months of the ${season} season answered: ${failure}`);
    return answers;
  }

  // Yesterday's games too, since a late game is still being played after midnight Eastern. A day
  // outside the season's months has none of its games, and a day ESPN didn't answer for is left
  // out, so it doesn't keep the other's games from counting.
  /** @param {number} season @param {ReturnType<typeof createFeedReadStatus>} status */
  async function readDays(season, status) {
    const months = new Set(EspnSeason.listSeasonMonths(season));
    const days = [now() - DAY_MS, now()]
      .map(formatEspnDay)
      .filter((day) => months.has(day.slice(0, 6)));
    const reads = await Promise.allSettled(
      days.map(async (day) => validateScoreboard(await fetchEspn(EspnSeason.nameDayRequest(day)))),
    );
    const failed = reads.find((read) => read.status === "rejected");
    if (failed) noteFailedRead(status, "days")(failed.reason);
    return reads.flatMap((read) => (read.status === "fulfilled" ? [read.value] : []));
  }

  /** @param {number} season @param {ReturnType<typeof createFeedReadStatus>} status */
  async function readStandings(season, status) {
    const url = EspnSeason.nameStandingsRequest(season);
    const conferences = await standingsFeeds
      .readFeed("standings", url, async () => trimEspnStandings(await fetchEspn(url)), {
        onFailure: status.noteFailure("standings"),
        onNextRead: status.noteNextRead,
        validate: (answer) => validateStandings(answer, season),
      })
      .catch(noteFailedRead(status, "standings"));
    return conferences && { conferences };
  }

  // The store names each of ESPN's games by an id it gives the game when it first sees it, which
  // never changes, so each game is asked about once while the loader lives.
  /** @param {any[]} games ESPN's games @param {number} season */
  async function readGameIds(games, season) {
    if (!identityLookup) throw new Error("The store has no identities to name the NBA's games by");
    for (const game of games.filter((game) => !gameIds.has(game.id))) {
      const facts = {
        ...identityPolicy.readGameFacts(game, season),
        away: game.away.team,
        home: game.home.team,
        start: game.start,
      };
      gameIds.set(
        game.id,
        await identityLookup.discover({
          type: "game",
          vendor: ESPN_VENDOR,
          vendorId: game.id,
          facts,
        }),
      );
    }
    return gameIds;
  }

  // A season none of whose games has begun has no standings of its own, so they aren't read.
  /** @param {number} season @param {number} requestedAt */
  async function fetchSnapshot(season, requestedAt) {
    const status = createFeedReadStatus();
    const months = await readMonths(season, status);
    const days = await readDays(season, status);
    if (days.length) await standingsFeeds.noteFinalCount(countFinals(days));
    const games = NbaSnapshot.listSeasonGames(months, days);
    const standings = NbaSnapshot.describeSeasonListing(games).hasSeasonBegun
      ? await readStandings(season, status)
      : null;
    const snapshot = NbaSnapshot.buildSnapshot(
      { months, days, standings },
      {
        season,
        gameIds: await readGameIds(games, season),
        savedStandings: (await readDoc(nameSeasonPath(season)))?.standings,
        now: requestedAt,
      },
    );
    return { ...snapshot, ...status.readStatus() };
  }

  const loadSnapshot = createReusedLoader(fetchSnapshot, SNAPSHOT_REUSE_MS, now);
  return { loadSnapshot };
}
