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
  listRecentEspnDays,
  readEspnDayMonth,
  readEspnDays,
} from "../../../../shared/worker/espn-adapter.js";
import { createEspnMonthReader } from "../../../../shared/worker/espn-months.js";
import { trimEspnStandings } from "../../../../shared/worker/espn-standings.js";
import { SNAPSHOT_REUSE_MS } from "../../../../shared/worker/basketball-season.js";
import { createReusedLoader, LIVE_CACHE_SECONDS } from "../../../../shared/worker/upstream.js";
import { nameSeasonPath } from "../../../../shared/page/store-path.js";

const ESPN_HEADERS = { accept: "application/json", "user-agent": "nba-page/1.0" };
const HOUR_MS = 60 * 60 * 1000;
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

  // A season none of whose months has ever answered lists none of its games, so an update can
  // fall back to the season before.
  /** @param {number} season @param {ReturnType<typeof createFeedReadStatus>} status */
  async function readMonths(season, status) {
    const { answers, failure } = await monthReader.readMonths(
      EspnSeason.listSeasonMonths(season),
      false,
    );
    if (failure) status.noteFailure("months")(failure);
    return answers;
  }

  // A day outside the season's months has none of its games.
  /** @param {number} season @param {ReturnType<typeof createFeedReadStatus>} status */
  async function readDays(season, status) {
    const months = new Set(EspnSeason.listSeasonMonths(season));
    const days = listRecentEspnDays(now()).filter((day) => months.has(readEspnDayMonth(day)));
    const { answers, missed } = await readEspnDays(days, async (day) =>
      validateScoreboard(await fetchEspn(EspnSeason.nameDayRequest(day))),
    );
    if (missed.length) status.noteFailedRead("days")(missed[0].error);
    return answers;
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
      .catch(status.noteFailedRead("standings"));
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
    const espn = NbaSnapshot.readEspnSeason(months, days);
    const standings = espn.hasSeasonBegun ? await readStandings(season, status) : null;
    const snapshot = NbaSnapshot.buildSnapshot(
      { espn, standings },
      {
        season,
        gameIds: await readGameIds(espn.games, season),
        savedStandings: (await readDoc(nameSeasonPath(season)))?.standings,
        now: requestedAt,
      },
    );
    return { ...snapshot, ...status.readStatus() };
  }

  const loadSnapshot = createReusedLoader(fetchSnapshot, SNAPSHOT_REUSE_MS, now);
  return { loadSnapshot };
}
