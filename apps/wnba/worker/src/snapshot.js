import { findTeamCodeByEspnId } from "../../page/js/teams.js";
import { mapById } from "#shared/nearest-games.js";
import * as WNBASnapshot from "./adapters/wnba.js";
import { createFeedKeeper, createMemoryStorage } from "../../../../shared/worker/feed-keeper.js";
import {
  createFeedReadStatus,
  describeFeedFailures,
} from "../../../../shared/worker/feed-failures.js";
import {
  listRecentEspnDays,
  readEspnDayMonth,
  readEspnDays,
  readIdentityGames,
} from "../../../../shared/worker/espn-adapter.js";
import { createEspnMonthReader, formatEspnMonth } from "../../../../shared/worker/espn-months.js";
import { trimEspnStandings } from "../../../../shared/worker/espn-standings.js";
import {
  listSeasonGames,
  readStoreGameId,
  renameSeasonGames,
  SNAPSHOT_REUSE_MS,
} from "../../../../shared/worker/basketball-season.js";
import { createReusedLoader, LIVE_CACHE_SECONDS } from "../../../../shared/worker/upstream.js";
import { createBackupReader } from "./backup-probe.js";
import { createGameEnds } from "./game-ends.js";
import { listEspnWatchedGames, readEspnSeason } from "./adapters/espn-season.js";
import { createEspnGameReader, readEndTime } from "./adapters/lead.js";
import { listUpcomingMeetings } from "./adapters/preview.js";
import { nameSchedulePath, nameSeasonPath } from "../../../../shared/page/store-path.js";
import { fetchEspnDay, fetchEspnJson, fetchWnbaJson } from "./wnba.js";
import { identityPolicy } from "./identity-policy.js";

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
// The schedule, bracket, and standings change as games end, and otherwise
// hardly at all, and the stats site is slow and quick to turn away a busy caller. ESPN's
// standings, read only while the league's fail, can lag a game's end by longer.
export const SLOW_FEEDS = {
  schedule: { maxAgeMs: DAY_MS, changesWithGames: true },
  standings: { maxAgeMs: DAY_MS, changesWithGames: true },
  bracket: { maxAgeMs: DAY_MS, changesWithGames: true },
  espnStandings: { maxAgeMs: HOUR_MS, changesWithGames: true },
};

// Where each feed's answer keeps its data.
const FEED_DATA = {
  scoreboard: (answer) => answer?.scoreboard?.games,
  schedule: (answer) => answer?.leagueSchedule?.gameDates,
  bracket: (answer) => answer?.bracket?.playoffBracketSeries,
  standings: (answer) => answer?.resultSets?.[0]?.rowSet,
};

const hasFeedData = (name, answer) => Array.isArray(FEED_DATA[name](answer));

// The players' averages a game, a request the snapshot doesn't read, since the player job reads
// their totals, but whose last answer the slow feeds' storage can still hold until it's forgotten,
// written out as it was read.
/** @param {number} season */
const nameAveragesRequest = (season) =>
  `https://stats.wnba.com/stats/leaguedashplayerstats?College=&Conference=&Country=&DateFrom=&DateTo=&Division=&DraftPick=&DraftYear=&GameScope=&GameSegment=&Height=&LastNGames=0&LeagueID=10&Location=&MeasureType=Base&Month=0&OpponentTeamID=0&Outcome=&PORound=0&PaceAdjust=N&PerMode=PerGame&Period=0&PlayerExperience=&PlayerPosition=&PlusMinus=N&Rank=N&Season=${season}&SeasonSegment=&SeasonType=Regular+Season&ShotClockRange=&StarterBench=&TeamID=0&VsConference=&VsDivision=&Weight=`;

// The league's feeds, then ESPN's standings, backup scores, channel listings, and copy of the
// season.
const FAILURE_ORDER = [
  ...Object.keys(FEED_DATA),
  "espnStandings",
  "backup",
  "networks",
  "espnSeason",
];

/** @param {Record<string, string>} failures */
const hasLeagueFailure = (failures) => Object.keys(FEED_DATA).some((name) => name in failures);

/**
 * Why each feed that didn't answer failed.
 * @param {Record<string, string>} failures
 */
export const describeFailures = (failures) => describeFeedFailures(failures, FAILURE_ORDER);

// ESPN can answer every day and still leave the scoreboard's games uncovered, so while the
// scoreboard is down and a score is due, days on which it neither lists one of the league's games
// ahead of its start nor scores one count as the backup failing.
/**
 * Why ESPN's backup, once it answered, left the scoreboard's games uncovered, or null when it
 * didn't.
 * @param {{ scoreboard: any, backup: import("./backup-probe.js").Backup | null }} responses
 * @param {{ scoreboardCover: string | null, hasScoreDue: boolean }} snapshot
 */
function describeCoverageGap({ scoreboard, backup }, snapshot) {
  if (!backup || scoreboard || snapshot.scoreboardCover || !snapshot.hasScoreDue) return null;
  const total = backup.answers.flatMap((answer) => answer.events ?? []).length;
  return `ESPN gave a score for none of the league's games on ${backup.days.join(" or ")}, of ${total} in all`;
}

const countFinals = (scoreboard) =>
  (scoreboard?.scoreboard?.games ?? []).filter((game) => game.gameStatus === 3).length;

// Whether the season is under way: once a game has started by the league's schedule while it
// lists the season, and otherwise once one is final by the saved one, which keeps a game under way
// as not yet played. Standings change only with a final, so the saved one asks no sooner than needed.
/**
 * @param {{ listsSeason: boolean, isBeforeSeason: boolean }} snapshot
 * @param {{ games?: { state: string }[] } | null} savedSchedule
 */
const hasSeasonBegun = (snapshot, savedSchedule) =>
  snapshot.listsSeason
    ? !snapshot.isBeforeSeason
    : (savedSchedule?.games ?? []).some((game) => game.state !== "pre");

/**
 * What the ledger keeps of a game the store names, from the league's game as built. A series names
 * its next game by its id and start alone.
 * @param {any} game
 * @param {number} season
 */
const describeGameFacts = (game, season) => ({
  ...identityPolicy.readGameFacts(game, season),
  ...(game.away?.team && { away: game.away.team }),
  ...(game.home?.team && { home: game.home.team }),
  ...(game.start && { start: game.start }),
});

/**
 * Each pair's meetings with each game named by the store's id for it, from the schedule the season
 * was named from.
 * @param {ReturnType<typeof listUpcomingMeetings>} pairs
 * @param {Map<string, string> | null} ids
 */
const renameMeetings = (pairs, ids) =>
  ids
    ? pairs.map((pair) => ({
        ...pair,
        meetings: (pair.meetings ?? []).map((game) => ({
          ...game,
          id: readStoreGameId(ids, game.id),
        })),
      }))
    : pairs;

/** @param {Map<string, string>} ends */
const addEnd = (ends) => (/** @type {any} */ game) =>
  ends.has(game.id) ? { ...game, end: ends.get(game.id) } : game;

// Reads the league for the store, and reads moments apart share one trip to it.
/**
 * @param {object} [options]
 * @param {(input: string, init: object) => Promise<Response>} [options.fetchImpl]
 * @param {() => number} [options.now]
 * @param {import("../../../../shared/worker/feed-keeper.js").FeedStorage} [options.storage]
 * @param {import("../../../../shared/worker/store-reads.js").ReadDoc} [options.readDoc]
 * @param {any} [options.identityLookup] the store's identity lookup, which vouches for ESPN's games
 */
export function createSnapshotLoader({
  fetchImpl = (input, init) => fetch(input, init),
  now = () => Date.now(),
  storage = createMemoryStorage(),
  readDoc = async () => null,
  identityLookup = null,
} = {}) {
  const slowFeeds = createFeedKeeper({ feeds: SLOW_FEEDS, now, storage });
  const espnGames = createEspnGameReader({ fetchImpl });
  const gameEnds = createGameEnds({
    loadEndTime: (game) =>
      espnGames
        .fetchSummary(
          { id: game.id, away: game.away.team, home: game.home.team, start: game.start },
          readDoc,
        )
        .then(readEndTime),
    now,
    storage,
  });

  /**
   * @param {keyof typeof FEED_DATA} name
   * @param {string} url
   */
  const fetchFeed = (name, url) =>
    fetchWnbaJson(fetchImpl, url, LIVE_CACHE_SECONDS, (answer) => hasFeedData(name, answer));

  // A kept answer is checked as a new one is, since it may have been saved before a check that
  // now turns it away.
  /**
   * @param {keyof typeof FEED_DATA} name
   * @param {number} season
   */
  const validateFeed = (name, season) => (/** @type {any} */ answer) =>
    WNBASnapshot.validateFeedResponse(name, answer, { season });

  /**
   * @param {keyof typeof FEED_DATA & keyof typeof SLOW_FEEDS} name
   * @param {string} url
   * @param {number} season
   * @param {{ isBehind?: (answer: any) => boolean, readAgain?: boolean, onFailure: (reason: string) => void, onNextRead: (at: number) => void }} options
   */
  const readSlowFeed = (name, url, season, options) =>
    slowFeeds.readFeed(name, url, () => fetchFeed(name, url), {
      ...options,
      validate: validateFeed(name, season),
    });

  /** @param {string} url */
  const fetchEspn = (url) => fetchEspnJson(fetchImpl, url, LIVE_CACHE_SECONDS);

  const networkMonths = createEspnMonthReader({
    fetchMonth: async (month) => {
      const data = await fetchEspn(WNBASnapshot.NETWORKS_REQUEST(month));
      WNBASnapshot.validateFeedResponse("networks", data);
      return data;
    },
    now,
    storage,
  });

  async function fetchBackup() {
    const days = listRecentEspnDays(now());
    const { answers, missed } = await readEspnDays(days, async (day) => {
      const answer = await fetchEspnDay(fetchImpl, day);
      WNBASnapshot.validateFeedResponse("backup", answer);
      return answer;
    });
    if (!answers.length) throw missed[0].error;
    return { days, answers, missed };
  }

  const readBackup = createBackupReader({ fetchBackup, now, storage });

  // Each month with a playoff game or a team's nearest game, as the schedule or the saved record
  // has them, and the months of the recent days, since the schedule may not have answered.
  function listNetworkMonths(schedule, season, record) {
    const savedGames = [...(record?.games ?? []), ...(record?.nearestGames ?? [])];
    const gameMonths = [
      ...WNBASnapshot.listScheduledStarts(schedule, season),
      ...savedGames.map((game) => game.start),
    ]
      .map(Date.parse)
      .filter(Number.isFinite)
      .map(formatEspnMonth);
    const recentMonths = listRecentEspnDays(now()).map(readEspnDayMonth);
    return [...new Set([...recentMonths, ...gameMonths])].sort();
  }

  async function readNetworks(schedule, season, verify, failures, record) {
    const months = listNetworkMonths(schedule, season, record);
    const { answers, failure } = await networkMonths.readMonths(months, verify);
    if (failure) failures.networks = failure;
    return answers.filter(Boolean);
  }

  /** @param {number} season */
  async function readSavedSeason(season) {
    const [record, schedule] = await Promise.all([
      readDoc(nameSeasonPath(season)),
      readDoc(nameSchedulePath(season)),
    ]);
    return { record, schedule };
  }

  /**
   * ESPN's league-wide and conference standings, which together say what the league's do.
   * @param {number} season
   * @param {{ onFailure: (reason: string) => void, onNextRead: (at: number) => void }} options
   */
  async function fetchEspnStandingsTables(season, options) {
    /** @param {boolean} isLeagueWide */
    const readTable = (isLeagueWide) => {
      const url = WNBASnapshot.ESPN_STANDINGS_REQUEST(season, { isLeagueWide });
      const load = async () => trimEspnStandings(await fetchEspn(url));
      return slowFeeds.readFeed("espnStandings", url, load, {
        ...options,
        validate: (answer) => WNBASnapshot.validateFeedResponse("espnStandings", answer),
      });
    };
    const [league, conferences] = await Promise.all([readTable(true), readTable(false)]);
    return { league, conferences };
  }

  async function fetchResponses(season, verify = false) {
    await slowFeeds.forgetFeed("players", nameAveragesRequest(season));
    const status = createFeedReadStatus();
    const { failures, noteFailure, noteFailedRead, noteNextRead } = status;
    const scoreboard = await fetchFeed("scoreboard", WNBASnapshot.REQUESTS.scoreboard)
      .then(validateFeed("scoreboard", season))
      .catch(noteFailedRead("scoreboard"));
    await slowFeeds.noteFinalCount(scoreboard ? countFinals(scoreboard) : null);
    const hasGamesLeftLive = (schedule) =>
      WNBASnapshot.listGamesLeftLive(schedule, scoreboard, season).size > 0;
    const [scheduleAnswer, bracket, standings] = await Promise.all([
      readSlowFeed("schedule", WNBASnapshot.REQUESTS.schedule, season, {
        isBehind: hasGamesLeftLive,
        readAgain: verify,
        onFailure: noteFailure("schedule"),
        onNextRead: noteNextRead,
      }).catch(noteFailedRead("schedule")),
      // A kept bracket can only hold a reminder back: a series' wins only grow, and the games
      // played count them too.
      readSlowFeed("bracket", WNBASnapshot.REQUESTS.bracket(season), season, {
        readAgain: verify,
        onFailure: noteFailure("bracket"),
        onNextRead: noteNextRead,
      }).catch(noteFailedRead("bracket")),
      readSlowFeed("standings", WNBASnapshot.REQUESTS.standings(season), season, {
        onFailure: noteFailure("standings"),
        onNextRead: noteNextRead,
      }).catch(noteFailedRead("standings")),
    ]);
    /** @param {any} schedule */
    const throwIfNoneAnswered = (schedule) => {
      if (!scoreboard && !schedule && !bracket)
        throw new Error(
          `None of the WNBA's feeds answered with data: ${describeFailures(failures)}`,
        );
    };
    // With no league feed answering, now or kept, nothing says which of ESPN's games are the
    // season's, so the update fails and the season stays as saved.
    throwIfNoneAnswered(scheduleAnswer);
    // A reminder goes out only on a current read of today's games. Each game a reminder can be due
    // for is played on the league's today, so a kept schedule stands in once the scoreboard lists
    // them all, or, while the scoreboard doesn't answer, once ESPN agrees with it on them all.
    /** @param {import("./backup-probe.js").Backup | null} [backup] */
    const isScheduleConfirmed = (backup = null) =>
      !verify ||
      !failures.schedule ||
      (scoreboard
        ? WNBASnapshot.isTodayOnScoreboard(scheduleAnswer, scoreboard, season, now())
        : WNBASnapshot.isTodayOnBackup(scheduleAnswer, backup, season, now()));
    const needsBackup = !scoreboard || (isScheduleConfirmed() && hasGamesLeftLive(scheduleAnswer));
    const { backup, failure, nextReadAt: probeAt } = await readBackup(needsBackup);
    noteNextRead(probeAt);
    if (failure) failures.backup = failure;
    const schedule = isScheduleConfirmed(backup) ? scheduleAnswer : null;
    throwIfNoneAnswered(schedule);
    // While a league feed fails or the schedule leaves a game under way, ESPN answers for the
    // saved season too, by the months its games are in and the day scoreboards just read.
    const saved = needsBackup || hasLeagueFailure(failures) ? await readSavedSeason(season) : null;
    // The networks are read only for a confirmed schedule, which may wait on ESPN's answer.
    const networks = await readNetworks(schedule, season, verify, failures, saved?.record);
    return {
      responses: { scoreboard, schedule, bracket, standings, backup, networks },
      saved,
      status,
    };
  }

  // ESPN's reads of the saved season. A season none of whose games has started has no standings
  // anywhere, so ESPN's aren't asked for.
  /**
   * @param {number} season
   * @param {any} responses
   * @param {{ record: any, schedule: any }} saved
   * @param {{ listsSeason: boolean, isBeforeSeason: boolean }} snapshot
   * @param {ReturnType<typeof createFeedReadStatus>} status
   */
  async function readEspnSeasonReads(season, responses, saved, snapshot, status) {
    const standings =
      "standings" in status.failures && hasSeasonBegun(snapshot, saved.schedule)
        ? await fetchEspnStandingsTables(season, {
            onFailure: status.noteFailure("espnStandings"),
            onNextRead: status.noteNextRead,
          }).catch(status.noteFailedRead("espnStandings"))
        : null;
    return {
      months: responses.networks ?? [],
      days: responses.backup?.answers ?? [],
      standings,
      ...saved,
    };
  }

  // A game the league's feeds may be behind on, or don't list in this update, is watched as the
  // store has it from ESPN, as ESPN moves it now or else as saved, so it ends by ESPN's word as a
  // game the league follows ends by the league's. A game can be both a playoff game and a team's
  // nearest, and is watched once.
  /**
   * @param {{ games: any[], nearestGames: any[], behindGames: string[] }} snapshot
   * @param {import("./adapters/espn-season.js").EspnSeasonReads | null} reads
   */
  function listWatchedGames(snapshot, reads) {
    const behind = new Set(snapshot.behindGames);
    const storedById = mapById(reads && listEspnWatchedGames(reads));
    const listedById = mapById([...snapshot.games, ...snapshot.nearestGames]);
    const listed = [...listedById.values()].map(
      (game) => (behind.has(game.id) && storedById.get(game.id)) || game,
    );
    const unlisted = [...storedById.values()].filter((game) => !listedById.has(game.id));
    return [...listed, ...unlisted];
  }

  /**
   * ESPN's copy of the saved season, for its merge, or null when it can't be read, which leaves
   * the league's answers to save on their own.
   * @param {import("./adapters/espn-season.js").EspnSeasonReads} reads
   * @param {Map<string, string>} ends
   * @param {ReturnType<typeof createFeedReadStatus>} status
   */
  async function readEspnCopy(reads, ends, status) {
    try {
      const espn = await readEspnSeason(reads, identityLookup, ends);
      if (espn.rejected)
        console.error(`ESPN's season answers had ${espn.rejected} rows the store couldn't read`);
      return espn;
    } catch (error) {
      return status.noteFailedRead("espnSeason")(error);
    }
  }

  // The store names each of the league's games by the id the ledger keeps for it, so every read
  // after the build names a game as the store does.
  /** @param {ReturnType<typeof WNBASnapshot.buildSnapshot>} built */
  async function nameSeasonGames(built) {
    if (!identityLookup) return { built, ids: null };
    /** @type {Map<string, string>} */
    const ids = await identityLookup.nameStoreIds(
      "game",
      listSeasonGames(built).map((game) => ({
        vendorId: game.id,
        facts: describeGameFacts(game, built.season),
      })),
    );
    return { built: renameSeasonGames(built, ids), ids };
  }

  /**
   * @param {number} season
   * @param {number} requestedAt
   * @param {boolean} [verify]
   */
  async function fetchSnapshot(season, requestedAt, verify = false) {
    const { responses, saved, status } = await fetchResponses(season, verify);
    const { built, ids } = await nameSeasonGames(
      WNBASnapshot.buildSnapshot(responses, { season, now: requestedAt }),
    );
    const reads = saved && (await readEspnSeasonReads(season, responses, saved, built, status));
    const ends = await gameEnds.readEnds(listWatchedGames(built, reads));
    const espn = reads && (await readEspnCopy(reads, ends, status));
    const snapshot = {
      ...built,
      games: built.games.map(addEnd(ends)),
      nearestGames: built.nearestGames.map(addEnd(ends)),
    };
    const { failures, nextReadAt } = status.readStatus();
    const coverageGap = describeCoverageGap(responses, snapshot);
    const networkIdentities = readIdentityGames(responses.networks ?? [], findTeamCodeByEspnId);
    const backupIdentities = readIdentityGames(
      responses.backup?.answers ?? [],
      findTeamCodeByEspnId,
    );
    return {
      ...snapshot,
      ...(espn && { espn }),
      identityRecords: {
        records: [...networkIdentities.records, ...backupIdentities.records],
        rejected: backupIdentities.rejected,
      },
      nextReadAt,
      failures: coverageGap ? { ...failures, backup: coverageGap } : failures,
      meetings: renameMeetings(listUpcomingMeetings(responses.schedule, snapshot), ids),
    };
  }

  const loadReusedSnapshot = createReusedLoader(fetchSnapshot, SNAPSHOT_REUSE_MS, now);
  const loadSnapshot = (season, { verify = false } = {}) =>
    verify ? fetchSnapshot(season, now(), true) : loadReusedSnapshot(season);

  return { loadSnapshot };
}
