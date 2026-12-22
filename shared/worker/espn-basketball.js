// A basketball league's season as ESPN's scoreboards and standings tell it, adapted to app-owned
// records and saved part by part. ESPN draws no bracket, so the playoff series come from the
// playoff games and the standings. Each league hands what differs: its months, rounds, seeding, and
// standings tables.
import { BasketballSnapshot, EspnCompetitionGame, validateSportsData } from "./sports-schema.js";
import * as BasketballSeason from "./basketball-season.js";
import {
  ESPN_VENDOR,
  fetchEspnJson,
  listEspnSeasonGames,
  listRecentEspnDays,
  nameEspnDayRequest,
  nameEspnHeaders,
  nameEspnNetworksRequest,
  readEspnDayMonth,
  readEspnDays,
} from "./espn-adapter.js";
import { createEspnMonthReader } from "./espn-months.js";
import {
  nameEspnStandingsRequest,
  readEspnStandings,
  readEspnStandingsTables,
  trimEspnStandings,
} from "./espn-standings.js";
import { createFeedKeeper, createMemoryStorage } from "./feed-keeper.js";
import { createFeedReadStatus, describeFeedFailures } from "./feed-failures.js";
import {
  createMergeRules,
  isGamePart,
  listGameParts,
  mergeSeasonRecord,
  mergeSeasonSchedule,
  readFeedFreshness,
} from "./basketball-documents.js";
import { createReusedLoader, LIVE_CACHE_SECONDS } from "./upstream.js";
import { nameSeasonPath } from "../page/store-path.js";
import { readEasternDay } from "../page/days.js";

/** @typedef {import("./espn-adapter.js").EspnCompetitionFacts} EspnCompetitionFacts */
/** @typedef {import("./feed-keeper.js").FeedStorage} FeedStorage */
/** @typedef {import("./store-reads.js").ReadDoc} ReadDoc */

/**
 * @typedef {object} PlayoffSeeding how a league places its first round's series in its bracket
 * @property {(row: any) => number | null} readPlace a team's place in the standings it's seeded by
 * @property {(row: any) => number} readSlotOffset where the team's part of the bracket starts, like
 *   its conference's
 * @property {Record<number, number>} firstRoundSlots the slot of each first-round series, from the
 *   top of its part of the bracket, by the better seed in it
 * @property {(round: number, position: number) => string} nameSeriesAt a series' id by its round
 *   and its place in that round, counted from 1 at the top
 */

/**
 * @typedef {object} EspnBasketballLeague
 * @property {string} name the league's short name, like nba
 * @property {string} sport ESPN's name for the league, like basketball/nba
 * @property {string} userAgent
 * @property {(season: number) => string[]} listSeasonMonths the months of a season, like 202610
 * @property {(year: number) => number[]} listPossibleSeasons the seasons that may be current in a
 *   calendar year, latest first
 * @property {Record<string, number>} rounds each playoff round's number by ESPN's abbreviation
 * @property {boolean} listsAllStar whether the season lists the league's All-Star games, between
 *   ESPN's own teams
 * @property {(id: string) => string | null} findTeam a team's code by ESPN's id
 * @property {(round: number) => number} countWinsNeeded
 * @property {number} regulationPeriods
 * @property {number} snapshotVersion
 * @property {any} identityPolicy
 * @property {PlayoffSeeding} seeding
 * @property {object} standings
 * @property {(season: number) => number} standings.nameSeason ESPN's year for the season's tables
 * @property {boolean} standings.isLeagueWide whether the league seeds its playoffs league-wide,
 *   from a table of its own beside the conferences'
 * @property {(clincher: string | null) => string | null} [standings.readClinch]
 */

/**
 * @typedef {object} EspnStandingsAnswers
 * @property {any} conferences
 * @property {any} [league]
 */

/** @typedef {{ seed: number, slot: number }} PlayoffPlace */

const PHASES = { 1: "preseason", 2: "regular", 3: "playoffs", 5: "play-in" };
const CUP_FINAL = "CC";
const ALL_STAR = "ALLSTAR";
const HOUR_MS = 60 * 60 * 1000;
// The standings change as games end, and ESPN's can lag a game's end.
const STANDINGS_FEED = { maxAgeMs: HOUR_MS, changesWithGames: true };
const STANDINGS_FEEDS = { standings: STANDINGS_FEED, leagueStandings: STANDINGS_FEED };
const FAILURE_ORDER = ["months", "days", "standings", "leagueStandings"];
const FIRST_ROUND_SEED_SUM = 9;

/**
 * Why each of ESPN's reads that didn't answer failed.
 * @param {Record<string, string>} failures
 */
const describeFailures = (failures) => describeFeedFailures(failures, FAILURE_ORDER);

/** @param {number} count @param {string} noun */
const countItems = (count, noun) => `${count} ${noun}${count === 1 ? "" : "s"}`;

// ESPN names an All-Star team for its captain, as "Team Coop", where a fan says "Coop".
/** @param {string | null} name */
const readAllStarName = (name) => name?.replace(/^team\s+/i, "").trim() || "TBD";

/** @param {any} game */
const isSeasonGame = (game) => game.phase !== "preseason";

/** @param {any[]} games */
const listSeasonTeams = (games) => [
  ...new Set(
    games
      .filter((game) => !game.allStar)
      .flatMap((game) => [game.away.team, game.home.team])
      .filter(Boolean),
  ),
];

/** @param {EspnBasketballLeague} league */
export function createEspnBasketball(league) {
  /**
   * A game as the league reads it. One of the season's with a team the league doesn't know throws,
   * so it counts as one the store can't read. Preseason and All-Star games are often against such
   * teams.
   * @param {any} game
   * @param {EspnCompetitionFacts} facts
   */
  function readCompetitionGame(
    game,
    { seasonType, competitionType, gameNumber, teamNames, hasUnknownTeam },
  ) {
    const record = validateSportsData(EspnCompetitionGame, {
      ...game,
      phase:
        seasonType === null ? undefined : PHASES[/** @type {keyof typeof PHASES} */ (seasonType)],
      isCupFinal: competitionType === CUP_FINAL,
      round: league.rounds[competitionType ?? ""] ?? null,
      number: gameNumber,
    });
    if (competitionType !== ALL_STAR) {
      if (hasUnknownTeam && isSeasonGame(record))
        throw new Error("ESPN lists a team the league doesn't know");
      return record;
    }
    if (!league.listsAllStar) return record;
    return {
      ...record,
      allStar: { away: readAllStarName(teamNames.away), home: readAllStarName(teamNames.home) },
    };
  }

  /**
   * The season's games, by ESPN's ids, each from a day's scoreboard read now where one lists it
   * and otherwise from its month's, counting the games each kind of scoreboard listed that it
   * couldn't read.
   * @param {any[]} months
   * @param {any[]} days
   */
  const listGames = (months, days) =>
    listEspnSeasonGames(months, days, league.findTeam, readCompetitionGame);

  /**
   * ESPN's games of the season, its preseason's left out, how many it couldn't read, and whether
   * it has them all: every month answered, listing no game it couldn't read. ESPN lists the
   * season's games once the league releases its schedule, and the season has no standings until
   * one has started.
   * @param {any[]} months ESPN's scoreboards of the season's months, each null when not read
   * @param {any[]} days ESPN's day scoreboards read now
   */
  function readEspnSeason(months, days) {
    const espn = listGames(months, days);
    const games = espn.games.filter(isSeasonGame);
    return {
      games,
      rejected: espn.rejected,
      listsEveryGame: months.every(Boolean) && espn.rejected.months === 0,
      listsSeason: games.length > 0,
      hasSeasonBegun: games.some((game) => game.state !== "pre"),
    };
  }

  // A play-in decides a league's last seeds after its standings are final, so only the better team
  // of a first-round series takes its seed from its place in them.
  /**
   * Each playoff team's seed and the place of its first-round series in the bracket.
   * @param {any[]} games the season's games
   * @param {any[]} standings
   * @returns {Map<string, PlayoffPlace>}
   */
  function placePlayoffTeams(games, standings) {
    const { readPlace, readSlotOffset, firstRoundSlots } = league.seeding;
    const rowByTeam = new Map(standings.map((row) => [row.team, row]));
    /** @type {Map<string, PlayoffPlace>} */
    const places = new Map();
    for (const game of games.filter((game) => game.round === 1)) {
      const rows = [rowByTeam.get(game.home.team), rowByTeam.get(game.away.team)];
      if (!rows[0] || !rows[1]) continue;
      const [better, other] = rows.sort((first, second) => readPlace(first) - readPlace(second));
      const place = readPlace(better);
      const slot = place === null ? undefined : firstRoundSlots[place];
      if (!slot) continue;
      const seriesSlot = slot + readSlotOffset(better);
      places.set(better.team, { seed: place, slot: seriesSlot });
      places.set(other.team, { seed: FIRST_ROUND_SEED_SUM - place, slot: seriesSlot });
    }
    return places;
  }

  // Each round's series takes the place of the two of the round before it that it follows.
  /** @param {any} game @param {Map<string, PlayoffPlace>} places */
  function nameGameSeries(game, places) {
    const slot = places.get(game.home.team)?.slot ?? places.get(game.away.team)?.slot;
    if (game.round === null || slot === undefined) return null;
    return league.seeding.nameSeriesAt(game.round, Math.ceil(slot / 2 ** (game.round - 1)));
  }

  /**
   * A game of ESPN's as the app records it, by the store's id for it.
   * @param {any} game ESPN's game
   * @param {string} id
   * @param {number} season
   * @param {Map<string, PlayoffPlace>} places
   */
  function readSeasonGame(game, id, season, places) {
    const isPlayoff = BasketballSeason.isPlayoffGame(game);
    /** @param {any} side */
    const readSide = (side) => ({
      team: side.team,
      seed: isPlayoff ? (places.get(side.team)?.seed ?? null) : null,
      score: side.score,
    });
    return {
      id,
      season,
      isCupFinal: game.isCupFinal,
      round: game.round,
      series: nameGameSeries(game, places),
      number: game.number,
      start: game.start,
      state: game.state,
      status: game.status,
      isTimeSet: game.isTimeSet,
      period: game.period,
      clock: game.clock,
      isIfNeeded: isPlayoff && game.number > league.countWinsNeeded(game.round),
      away: readSide(game.away),
      home: readSide(game.home),
      networks: game.networks,
      ...(game.allStar && { allStar: game.allStar }),
      ...(game.arena && { arena: game.arena }),
      ...(game.isNeutral && { isNeutral: true }),
    };
  }

  /**
   * Each series of the playoff games, with its wins, its winner, and its next game.
   * @param {any[]} playoffGames
   */
  const countSeries = (playoffGames) =>
    BasketballSeason.countSeriesFromGames(playoffGames, league.countWinsNeeded).map((series) => ({
      ...series,
      nextGame: series.winner ? null : BasketballSeason.findNextGame(series.id, playoffGames),
    }));

  /**
   * ESPN's standings as the league's, once they list every team of the season once and count more
   * games played than the saved ones, and otherwise null.
   * @param {EspnStandingsAnswers | null} answers
   * @param {any[] | undefined} savedStandings
   * @param {any[]} games the season's games, whose teams the standings must list
   */
  const readStandings = (answers, savedStandings, games) =>
    readEspnStandingsTables(answers, savedStandings, {
      findTeam: league.findTeam,
      teams: listSeasonTeams(games),
      readClinch: league.standings.readClinch,
    });

  /**
   * The reads ESPN didn't answer whole: its standings once the season has begun, or its months
   * while they don't list every game.
   * @param {{ espn: ReturnType<typeof readEspnSeason>, standings: EspnStandingsAnswers | null }} responses
   */
  const listMissingReads = ({ espn, standings }) => [
    ...(standings || !espn.hasSeasonBegun ? [] : ["standings"]),
    ...(espn.listsEveryGame ? [] : ["months"]),
  ];

  /**
   * The season's record and schedule from ESPN's reads, each game by the store's id for ESPN's,
   * and leaving out a game the store has no id for yet. Without ESPN's standings, the saved ones
   * seed the playoffs.
   * @param {{ espn: ReturnType<typeof readEspnSeason>, standings: EspnStandingsAnswers | null }} responses
   * @param {object} options
   * @param {number} options.season
   * @param {Map<string, string>} options.gameIds the store's id for each game, by ESPN's
   * @param {any[]} [options.savedStandings]
   * @param {number} [options.now]
   */
  function buildSnapshot(responses, { season, gameIds, savedStandings, now = Date.now() }) {
    const { espn } = responses;
    const read = readStandings(responses.standings, savedStandings, espn.games);
    const standings = read.standings ?? savedStandings ?? [];
    const places = placePlayoffTeams(espn.games, standings);
    const listedGames = BasketballSeason.sortByStart(
      espn.games
        .filter((game) => gameIds.has(game.id))
        .map((game) =>
          readSeasonGame(game, /** @type {string} */ (gameIds.get(game.id)), season, places),
        ),
    );
    const parts = BasketballSeason.describeSeasonParts(
      listedGames,
      countSeries(listedGames.filter(BasketballSeason.isPlayoffGame)),
      { teams: listSeasonTeams(espn.games), countWinsNeeded: league.countWinsNeeded },
    );
    return validateSportsData(BasketballSnapshot, {
      version: league.snapshotVersion,
      season,
      asOf: new Date(now).toISOString(),
      games: parts.games,
      nearestGames: parts.nearestGames,
      schedule: parts.schedule,
      series: parts.series,
      putOffStarts: parts.putOffStarts,
      standings,
      listsSeason: espn.listsSeason,
      missing: listMissingReads(responses),
    });
  }

  /**
   * How long the next update waits, from the playoff games and each team's nearest games.
   * @param {any} snapshot
   * @param {number} [now]
   */
  const choosePollDelay = (snapshot, now = Date.now()) =>
    BasketballSeason.choosePollDelay({
      games: [...(snapshot?.games ?? []), ...(snapshot?.nearestGames ?? [])],
      series: snapshot?.series,
      putOffStarts: snapshot?.putOffStarts,
      regulationPeriods: league.regulationPeriods,
      now,
    });

  /** @param {string} month like 202612 */
  const nameMonthRequest = (month) => nameEspnNetworksRequest(league.sport, month);
  /** @param {string} day like 20261216 */
  const nameDayRequest = (day) => nameEspnDayRequest(league.sport, day);

  /**
   * @param {number} season
   * @param {{ isLeagueWide?: boolean }} [options]
   */
  const nameStandingsRequest = (season, options) =>
    nameEspnStandingsRequest(league.sport, league.standings.nameSeason(season), options);

  // ESPN answers for a season not yet begun with the last one's standings, whose games played the
  // new season's wouldn't pass until its end, so a table counts only for the season it names.
  /**
   * Whether ESPN's standings, trimmed, are the season's.
   * @param {any} answer
   * @param {number} season
   */
  function isSeasonStandings(answer, season) {
    /** @type {any[]} */
    const tables = answer?.standings ? [answer] : (answer?.children ?? []);
    const year = league.standings.nameSeason(season);
    return tables.length > 0 && tables.every((table) => table.standings?.season === year);
  }

  /** @param {any[]} days ESPN's day scoreboards */
  const countFinals = (days) =>
    listGames([], days).games.filter((game) => game.state === "final").length;

  /**
   * @param {object} [options]
   * @param {(input: string, init: object) => Promise<Response>} [options.fetchImpl]
   * @param {() => number} [options.now]
   * @param {FeedStorage} [options.storage]
   * @param {ReadDoc} [options.readDoc]
   * @param {any} [options.identityLookup] the store's identity lookup, which names ESPN's games
   * @param {(snapshot: any) => Promise<any>} [options.addToSnapshot] what a league adds to each
   *   season it reads, as the WNBA adds when each game seen live ended
   */
  function createSnapshotLoader({
    fetchImpl = (input, init) => fetch(input, init),
    now = () => Date.now(),
    storage = createMemoryStorage(),
    readDoc = async () => null,
    identityLookup = null,
    addToSnapshot = async (snapshot) => snapshot,
  } = {}) {
    const headers = nameEspnHeaders(league.userAgent);
    const standingsFeeds = createFeedKeeper({ feeds: STANDINGS_FEEDS, now, storage });

    /** @param {string} url */
    const fetchEspn = (url) => fetchEspnJson(fetchImpl, url, LIVE_CACHE_SECONDS, headers);

    /** @param {any} answer */
    function validateScoreboard(answer) {
      if (!Array.isArray(answer?.events)) throw new Error("ESPN's scoreboard listed no events");
      return answer;
    }

    const monthReader = createEspnMonthReader({
      fetchMonth: async (month) => validateScoreboard(await fetchEspn(nameMonthRequest(month))),
      now,
      storage,
    });

    // A season none of whose months has ever answered lists none of its games, so an update can
    // fall back to another season. A read to verify asks again for each month not yet final.
    /**
     * @param {number} season
     * @param {boolean} verify
     * @param {ReturnType<typeof createFeedReadStatus>} status
     */
    async function readMonths(season, verify, status) {
      const { answers, failure } = await monthReader.readMonths(
        league.listSeasonMonths(season),
        verify,
      );
      if (failure) status.noteFailure("months")(failure);
      return answers;
    }

    // A day outside the season's months has none of its games.
    /** @param {number} season @param {ReturnType<typeof createFeedReadStatus>} status */
    async function readDays(season, status) {
      const months = new Set(league.listSeasonMonths(season));
      const days = listRecentEspnDays(now()).filter((day) => months.has(readEspnDayMonth(day)));
      const { answers, missed } = await readEspnDays(days, async (day) =>
        validateScoreboard(await fetchEspn(nameDayRequest(day))),
      );
      if (missed.length) status.noteFailedRead("days")(missed[0].error);
      return answers;
    }

    // A table with a row the store can't read can't place every team, so the last whole one stays.
    /** @param {any} answer @param {number} season */
    function validateStandings(answer, season) {
      if (!isSeasonStandings(answer, season))
        throw new Error(`ESPN's standings weren't of the ${season} season`);
      const { rejected } = readEspnStandings(answer, league.findTeam);
      if (rejected)
        throw new Error(
          `ESPN's standings had ${countItems(rejected, "row")} the store couldn't read`,
        );
    }

    /**
     * @param {"standings" | "leagueStandings"} feed
     * @param {string} url
     * @param {number} season
     * @param {ReturnType<typeof createFeedReadStatus>} status
     */
    const readStandingsTable = (feed, url, season, status) =>
      standingsFeeds
        .readFeed(feed, url, async () => trimEspnStandings(await fetchEspn(url)), {
          onFailure: status.noteFailure(feed),
          onNextRead: status.noteNextRead,
          validate: (answer) => validateStandings(answer, season),
        })
        .catch(status.noteFailedRead(feed));

    // The conferences' table places each team in its conference, and a league that seeds its
    // playoffs league-wide places it in the league from a table of its own.
    /** @param {number} season @param {ReturnType<typeof createFeedReadStatus>} status */
    async function fetchStandingsTables(season, status) {
      const conferences = await readStandingsTable(
        "standings",
        nameStandingsRequest(season),
        season,
        status,
      );
      if (!conferences) return null;
      if (!league.standings.isLeagueWide) return { conferences };
      const leagueTable = await readStandingsTable(
        "leagueStandings",
        nameStandingsRequest(season, { isLeagueWide: true }),
        season,
        status,
      );
      return leagueTable ? { conferences, league: leagueTable } : null;
    }

    // A scoreboard that lists a game the store can't read still gives the rest, but isn't whole,
    // so the merge won't take a game away by it. A read that failed outright says so first.
    /**
     * @param {{ months: number, days: number }} rejected
     * @param {ReturnType<typeof createFeedReadStatus>} status
     */
    function noteUnreadGames(rejected, status) {
      for (const feed of /** @type {const} */ (["months", "days"])) {
        if (rejected[feed] && !status.failures[feed])
          status.noteFailure(feed)(
            `ESPN listed ${countItems(rejected[feed], "game")} the store couldn't read`,
          );
      }
    }

    // The store names each of ESPN's games by the id the ledger gives it when it first sees it.
    /** @param {any[]} games ESPN's games @param {number} season */
    function readGameIds(games, season) {
      if (!identityLookup)
        throw new Error(
          `The store has no identities to name the ${league.name.toUpperCase()}'s games by`,
        );
      return BasketballSeason.nameStoreGameIds(
        identityLookup,
        league.identityPolicy,
        games,
        season,
      );
    }

    // A season none of whose games has begun has no standings of its own, so they aren't read.
    /** @param {number} season @param {number} requestedAt @param {boolean} [verify] */
    async function fetchSnapshot(season, requestedAt, verify = false) {
      const status = createFeedReadStatus();
      const months = await readMonths(season, verify, status);
      const days = await readDays(season, status);
      if (days.length) await standingsFeeds.noteFinalCount(countFinals(days));
      const espn = readEspnSeason(months, days);
      noteUnreadGames(espn.rejected, status);
      const standings = espn.hasSeasonBegun ? await fetchStandingsTables(season, status) : null;
      const snapshot = buildSnapshot(
        { espn, standings },
        {
          season,
          gameIds: await readGameIds(espn.games, season),
          savedStandings: (await readDoc(nameSeasonPath(season)))?.standings,
          now: requestedAt,
        },
      );
      return addToSnapshot({ ...snapshot, ...status.readStatus() });
    }

    const loadReusedSnapshot = createReusedLoader(
      fetchSnapshot,
      BasketballSeason.SNAPSHOT_REUSE_MS,
      now,
    );
    // A read to verify reads afresh rather than share a recent one.
    /** @type {(season: number, options?: { verify?: boolean }) => Promise<any>} */
    const loadSnapshot = (season, { verify = false } = {}) =>
      verify ? fetchSnapshot(season, now(), true) : loadReusedSnapshot(season);
    return { loadSnapshot };
  }

  // ESPN lists a season's games once the league releases its schedule, months before it starts,
  // so the current season is the latest of those that may be that ESPN lists.
  /**
   * @param {(season: number) => Promise<any>} loadSnapshot
   * @param {number} now
   */
  async function loadCurrentSnapshot(loadSnapshot, now) {
    const seasons = league.listPossibleSeasons(readEasternDay(now).year);
    const snapshots = [];
    for (const season of seasons) {
      const snapshot = await loadSnapshot(season);
      if (snapshot.listsSeason) return snapshot;
      snapshots.push(snapshot);
    }
    const reasons = snapshots.map(describeSeasonFailures).filter(Boolean).join("; ");
    const [latest, ...earlier] = seasons;
    const named = `${earlier.toReversed().join(", ")} or ${latest}`;
    throw new Error(`ESPN lists no games of the ${named} season${reasons && `: ${reasons}`}`);
  }

  /** @param {any} docs @param {any} snapshot */
  async function saveSnapshot(docs, snapshot) {
    const merge = { season: snapshot.season, asOf: snapshot.asOf, rules: MERGE_RULES };
    await mergeSeasonRecord(docs, { ...merge, answers: [describeRecord(snapshot)] });
    await mergeSeasonSchedule(docs, { ...merge, answers: [describeSchedule(snapshot)] });
  }

  /** @param {{ missing?: string[], failures?: Record<string, string> }} snapshot */
  function describeSnapshotStatus(snapshot) {
    const missing = snapshot.missing ?? [];
    return {
      error: missing.length ? `${league.name}_feeds_missing` : "",
      detail: missing.join(", "),
      reasons: describeFailures(snapshot.failures ?? {}),
    };
  }

  return {
    listGames,
    readEspnSeason,
    readStandings,
    isSeasonStandings,
    nameMonthRequest,
    nameDayRequest,
    nameStandingsRequest,
    buildSnapshot,
    choosePollDelay,
    createSnapshotLoader,
    loadCurrentSnapshot,
    saveSnapshot,
    readUpdates,
    describeSnapshotStatus,
  };
}

/**
 * The saved record, which the store tells what an update changed by.
 * @param {any} docs
 * @param {number} year
 */
const readUpdates = (docs, year) => docs.read(nameSeasonPath(year));

/** @param {{ season: number, failures?: Record<string, string> }} snapshot */
function describeSeasonFailures({ season, failures = {} }) {
  const reasons = describeFailures(failures);
  return reasons && `${season}, ${reasons}`;
}

export const STATUS_FIELDS = { reasons: "" };

const MERGE_RULES = createMergeRules(ESPN_VENDOR);

// ESPN is the league's only source, so a read that failed leaves what it feeds as saved. A month
// whose read failed may still stand in with an answer kept from before, which lists every game but
// can't take one away. The series and each team's nearest games need every game, and the merge
// refuses a series whose wins go back.
/** @param {{ missing: string[], failures?: Record<string, string> }} snapshot */
function readMonthFeeds(snapshot) {
  const isFresh = readFeedFreshness(snapshot);
  return {
    listsEveryGame: !snapshot.missing.includes("months"),
    isComplete: isFresh("months"),
    hasStandings: isFresh("standings") && isFresh("leagueStandings"),
  };
}

/** @param {any} snapshot */
function describeRecord(snapshot) {
  const { listsEveryGame, isComplete, hasStandings } = readMonthFeeds(snapshot);
  /** @type {Record<string, boolean>} */
  const answered = {
    version: true,
    nearest: listsEveryGame,
    series: listsEveryGame,
    standings: hasStandings,
  };
  return {
    source: ESPN_VENDOR,
    parts: {
      version: snapshot.version,
      ...(listsEveryGame && { nearest: snapshot.nearestGames.map((game) => game.id) }),
      ...listGameParts([...snapshot.nearestGames, ...snapshot.games]),
      ...(listsEveryGame && { series: snapshot.series }),
      ...(hasStandings && { standings: snapshot.standings }),
    },
    isCompleteFor: (/** @type {string} */ name) => (isGamePart(name) ? isComplete : answered[name]),
  };
}

/** @param {any} snapshot */
function describeSchedule(snapshot) {
  const { isComplete } = readMonthFeeds(snapshot);
  return {
    source: ESPN_VENDOR,
    parts: { version: snapshot.version, ...listGameParts(snapshot.schedule) },
    isCompleteFor: () => isComplete,
  };
}
