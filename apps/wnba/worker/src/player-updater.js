import {
  createRequestBudget,
  RequestBudgetExhausted,
} from "../../../../shared/worker/request-budget.js";
import { isSameJson } from "#shared/compare.js";
import { settleReads } from "../../../../shared/worker/upstream.js";
import {
  tryPastSeason,
  createPerStoreJob,
  createSavedDocs,
  listPastSeasons,
} from "../../../../shared/worker/background-job.js";
import { createFeedKeeper } from "../../../../shared/worker/feed-keeper.js";
import {
  catchFailure,
  noteFailure,
  readJobFeed,
  runWithStatus,
} from "../../../../shared/worker/job-status.js";
import { nameCountKey, LEAGUE_READS_COUNT } from "../../../../shared/worker/season-store.js";
import { isStillPlaying } from "../../page/js/series.js";
import { TEAMS } from "../../page/js/teams.js";
import {
  GAME_LOG_COLUMNS,
  PLAYOFFS,
  REGULAR_SEASON,
  TEAM_GAME_COLUMNS,
  TOTALS_FEED_COLUMNS,
  describeSeasonPlayers,
  validatePlayerFeed,
  nameGameLogRequest,
  nameNumbersKey,
  nameRanksKey,
  nameTeamGameLogRequest,
  nameTotalsRequest,
} from "./adapters/player.js";
import { fetchInjuries, listOutPlayers } from "./injuries.js";
import { namePlayerIndexKey } from "#shared/page-search.js";
import { nameOvertimesKey } from "../../page/js/search-pages.js";
import { describeOvertimes } from "./overtimes.js";
import { describeAveragesDoc, listLeaders, nameAveragesKey, splitName } from "./season-averages.js";
import { indexRosters } from "./player-index.js";
import { VENDOR_ID, nameSchedulePath, nameSeasonPath } from "../../../../shared/page/store-path.js";
import {
  LEAGUE_STORE_IDS,
  createStoreIds,
  nameStoreGameIds,
} from "../../../../shared/worker/basketball-season.js";
import { identityPolicy } from "./identity-policy.js";
import { readCurrentSeason } from "../../../../shared/worker/store-reads.js";
import {
  describeRoster,
  validateRosterFeed,
  nameLeagueRosterRequest,
  namePlayerListRequest,
  nameRosterKey,
} from "./adapters/roster.js";
import { fetchWnbaJson, hasTable, readTable, trimColumns } from "./wnba.js";
import {
  describeEspnLeagueRoster,
  fetchEspnRoster,
  mapEspnPlayers,
  nameEspnRosterRequest,
} from "./adapters/espn-roster.js";
import { EspnRoster, validateSportsData } from "../../../../shared/worker/sports-schema.js";

// Keeps what player and roster sheets show, and the list of players search finds, so a tap reads
// only the store and never waits on the league. Each run reads only the feeds that may have
// changed: every player's totals and game logs and every team's games as a game ends, each team's
// roster every few hours, ESPN's in place of one of the current season's while the league refuses
// it, the league's list of every player once a day, and ESPN's injury report, once for the whole
// league, every hour while a team still plays. It keeps each feed trimmed to the columns the sheets
// read, and saves only the documents that changed: each team's roster, each player's numbers, and
// the season's ranked numbers, which go after them, so a season that has them is whole, every
// player's averages, for her team's Roster, and with them each team's leading scorers in the
// season's record, from the totals her sheet is worked out from, the finals that went to overtime,
// for search, and, once every team's roster has answered, the season's list of players. Live runs
// report in `players/status`, including how often a sheet needed a league read.
// A separate historical run fills one past season at a time, newest first, and reports its active
// work in `players-history/status`. A completed season is read again only when its required
// columns change.

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const RUN_DELAY_MS = 5 * MINUTE_MS;
const STATUS_KEY = "players/status";
export const PLAYER_JOB = "players";
const TEAM_KEYS = Object.keys(TEAMS);
// While the league refuses every roster, a run already makes one request per team, so ESPN's
// rosters come a few a run to keep the alarm's requests under the store's allowance.
export const ESPN_ROSTER_READS_PER_RUN = 3;

/** @param {{ at: number }} first @param {{ at: number }} second */
const compareReadTimes = (first, second) => (first.at === second.at ? 0 : first.at - second.at);

export const FEEDS = {
  totals: { maxAgeMs: 6 * HOUR_MS, changesWithGames: true },
  playerGames: { maxAgeMs: 6 * HOUR_MS, changesWithGames: true },
  teamGames: { maxAgeMs: 6 * HOUR_MS, changesWithGames: true },
  roster: { maxAgeMs: 6 * HOUR_MS, changesWithGames: false },
  espnRoster: { maxAgeMs: 6 * HOUR_MS, changesWithGames: false },
  playerList: { maxAgeMs: 24 * HOUR_MS, changesWithGames: false },
  out: { maxAgeMs: HOUR_MS, changesWithGames: false },
};

const ROSTER_COLUMNS = [
  "PLAYER_ID",
  "PLAYER",
  "NUM",
  "POSITION",
  "HEIGHT",
  "BIRTH_DATE",
  "COACH_TYPE",
  "COACH_NAME",
];
const PLAYER_LIST_COLUMNS = [
  "PERSON_ID",
  "PLAYER_FIRST_NAME",
  "PLAYER_LAST_NAME",
  "COLLEGE",
  "COUNTRY",
  "FROM_YEAR",
];

// A team no one reads ESPN for, or whose report didn't answer, has no one out.
/** @type {import("./injuries.js").OutPlayer[]} */
const NO_ONE_OUT = [];
/** @type {Record<string, import("./injuries.js").OutPlayer[]>} */
const NO_TEAM_OUT = {};

/** @typedef {import("../../../../shared/worker/season-store.js").JobContext} JobContext */
/** @typedef {ReturnType<typeof createRequestBudget>} RequestBudget */
/**
 * What a run did, for its status: how many times it read each feed, how many documents it saved
 * in each collection, and the past season it filled.
 * @typedef {object} RunLog
 * @property {Record<string, number>} feeds
 * @property {Record<string, number>} saved
 * @property {{ season: number, isWhole: boolean } | null} pastSeason
 */
/** @typedef {import("../../../../shared/worker/job-status.js").RunContext & { log: RunLog }} RunContext */

/** @returns {RunLog} */
const createRunLog = () => ({ feeds: {}, saved: {}, pastSeason: null });

/**
 * @param {Record<string, number>} counts
 * @param {string} name
 */
const addOne = (counts, name) => {
  counts[name] = (counts[name] ?? 0) + 1;
};

/**
 * A fetch that counts each read of a feed that went out, answered or not, and none the run's
 * budget refused.
 * @param {Record<string, number>} feeds
 * @param {string} name
 * @param {typeof fetch} fetchImpl
 * @returns {typeof fetch}
 */
const countFeedReads = (feeds, name, fetchImpl) => async (input, init) => {
  try {
    const response = await fetchImpl(input, init);
    addOne(feeds, name);
    return response;
  } catch (error) {
    if (!(error instanceof RequestBudgetExhausted)) addOne(feeds, name);
    throw error;
  }
};

/** @param {number} season */
const nameFilledKey = (season) => `filled:${season}`;
// What a filled season was kept with, its columns and the documents saved from them, so one
// filled with fewer is filled again.
const FILLED_WITH = [
  ...new Set([...TOTALS_FEED_COLUMNS, ...GAME_LOG_COLUMNS, ...TEAM_GAME_COLUMNS]),
  "averages",
].join(" ");
// Says every past season was filled with these, and has its list of players, while this one was
// current, so a run lists the store's seasons again only once the store moves on, which makes the
// current season a past one, or the sheets come to read more.
const ALL_FILLED_KEY = "allFilled";
/** @param {number} current */
const describeAllFilled = (current) => `${current} ${FILLED_WITH} player-index`;

/**
 * How many of a season's games, regular season and playoffs, the store has seen end.
 * @param {any} schedule the season's schedule as the store keeps it
 */
const countFinals = (schedule) =>
  Array.isArray(schedule?.games)
    ? schedule.games.filter((/** @type {any} */ game) => game.state === "final").length
    : null;

/** @param {string} url @param {string[]} columns */
const nameStatsFeedKey = (url, columns) => `${url} ${columns.join(" ")}`;

/**
 * A team's roster as the league writes it, and the feed it came from, so a roster that can't be
 * kept rejects that feed's answer.
 * @typedef {{ answer: any, feed: string, key: string }} RosterAnswer
 */

// Each season's totals as they were kept without each player's team, under a key no run reads,
// written out as they were kept, since a change to how the totals are read now can't change it.
/** @param {number} season */
const nameOldTotalsRequest = (season) =>
  `https://stats.wnba.com/stats/leaguedashplayerstats?College=&Conference=&Country=&DateFrom=&DateTo=&Division=&DraftPick=&DraftYear=&GameScope=&GameSegment=&Height=&LastNGames=0&LeagueID=10&Location=&MeasureType=Base&Month=0&OpponentTeamID=0&Outcome=&PORound=0&PaceAdjust=N&PerMode=Totals&Period=0&PlayerExperience=&PlayerPosition=&PlusMinus=N&Rank=N&Season=${season}&SeasonSegment=&SeasonType=Regular+Season&ShotClockRange=&StarterBench=&TeamID=0&VsConference=&VsDivision=&Weight= PLAYER_ID PLAYER_NAME GP MIN PTS REB AST STL BLK TOV FGM FGA FG3M FG3A FTM FTA`;

/** @param {unknown} id */
const isLeagueId = (id) => VENDOR_ID.test(String(id));

/**
 * Each player a season's feeds name, by the league's id, with her name.
 * @param {{ stats: any[] | null, rosterAnswers: (RosterAnswer | null)[] }} answers
 */
function listSeasonPlayers({ stats, rosterAnswers }) {
  const [totals, regularGames, playoffGames] = stats ?? [];
  const statRows = [
    ...readTable(totals, "LeagueDashPlayerStats"),
    ...readTable(regularGames, "PlayerGameLogs"),
    ...readTable(playoffGames, "PlayerGameLogs"),
  ].map((row) => ({ id: row.PLAYER_ID, name: row.PLAYER_NAME }));
  const rosterRows = rosterAnswers
    .flatMap((roster) => (roster ? readTable(roster.answer, "CommonTeamRoster") : []))
    .map((row) => ({ id: row.PLAYER_ID, name: row.PLAYER }));
  return [...statRows, ...rosterRows].filter((player) => isLeagueId(player.id));
}

/**
 * Each game a season's game logs name, by the league's id.
 * @param {any[] | null} stats
 */
function listSeasonGames(stats) {
  const [, regularGames, playoffGames, teamRegularGames, teamPlayoffGames] = stats ?? [];
  const rows = [
    ...readTable(regularGames, "PlayerGameLogs"),
    ...readTable(playoffGames, "PlayerGameLogs"),
    ...readTable(teamRegularGames, "LeagueGameLog"),
    ...readTable(teamPlayoffGames, "LeagueGameLog"),
  ];
  return rows.map((row) => String(row.GAME_ID)).filter(isLeagueId);
}

/**
 * The store's id for each player and game a season's feeds name: the league's while the store
 * names its records by the league's ids, and otherwise the ledger's, minted for each it first sees.
 * @param {ReturnType<typeof import("../../../../shared/worker/identity.js").createIdentityLookup> | null} lookup
 * @param {number} season
 * @param {{ stats: any[] | null, rosterAnswers: (RosterAnswer | null)[] }} answers
 * @returns {Promise<import("../../../../shared/worker/basketball-season.js").StoreIds>}
 */
async function nameSeasonRecords(lookup, season, answers) {
  if (!lookup) return LEAGUE_STORE_IDS;
  const player = await lookup.nameStoreIds(
    "player",
    listSeasonPlayers(answers).map(({ id, name }) => ({
      vendorId: String(id),
      facts: { ...(typeof name === "string" && splitName(name)), season },
    })),
  );
  const games = listSeasonGames(answers.stats).map((id) => ({ id }));
  const game = await nameStoreGameIds(lookup, identityPolicy, games, season);
  return createStoreIds({ player, game });
}

/** One store's update, with what it keeps between runs while it stays in memory. */
function createStoreUpdate(historyOnly = false) {
  /** @type {ReturnType<typeof createFeedKeeper> | null} */
  let keeper = null;
  const savedDocs = createSavedDocs();

  /**
   * @param {RunContext} context
   * @param {string} key
   * @param {any} doc
   */
  async function saveDoc({ docs, log }, key, doc) {
    if (await savedDocs.saveDoc(docs, key, doc)) addOne(log.saved, key.split("/")[0]);
  }

  /**
   * @param {RunContext} context
   * @param {{ season: number, name: string, label: string, url: string, table: string, columns: string[], validate: (answer: any) => unknown, onFailure?: () => void }} feed
   */
  const readStats = (context, { season, name, label, url, table, columns, validate, onFailure }) =>
    readJobFeed(context, /** @type {ReturnType<typeof createFeedKeeper>} */ (keeper), {
      name,
      key: nameStatsFeedKey(url, columns),
      label: `${season}'s ${label}`,
      validate,
      onFailure,
      load: async () =>
        trimColumns(
          await fetchWnbaJson(
            countFeedReads(context.log.feeds, name, context.fetchImpl),
            url,
            null,
            hasTable(table),
          ),
          columns,
        ),
    });

  /**
   * @param {RunContext} context
   * @param {number} season
   * @param {string} name
   * @param {string} label
   * @param {string} url
   * @param {string} table
   * @param {string[]} columns
   */
  const readPlayerStats = (context, season, name, label, url, table, columns) =>
    readStats(context, {
      season,
      name,
      label,
      url,
      table,
      columns,
      validate: (answer) => validatePlayerFeed(answer, table),
    });

  /**
   * Who ESPN lists as out on each team today, and why, or no one when ESPN hasn't answered.
   * @param {RunContext} context
   */
  const readOutPlayers = (context) =>
    readJobFeed(context, /** @type {ReturnType<typeof createFeedKeeper>} */ (keeper), {
      name: "out",
      key: "league",
      label: "the injury report",
      load: async () =>
        listOutPlayers(
          await fetchInjuries(countFeedReads(context.log.feeds, "out", context.fetchImpl), null),
        ),
    }).catch(() => NO_TEAM_OUT);

  /** @param {number} season */
  const forgetOldTotals = (season) =>
    /** @type {ReturnType<typeof createFeedKeeper>} */ (keeper).forgetFeed(
      "totals",
      nameOldTotalsRequest(season),
    );

  /**
   * @param {RunContext} context
   * @param {number} season
   */
  async function readSeasonFeeds(context, season) {
    return settleReads([
      readPlayerStats(
        context,
        season,
        "totals",
        "regular-season totals",
        nameTotalsRequest(season),
        "LeagueDashPlayerStats",
        TOTALS_FEED_COLUMNS,
      ),
      ...[REGULAR_SEASON, PLAYOFFS].map((seasonType) =>
        readPlayerStats(
          context,
          season,
          "playerGames",
          `${seasonType === PLAYOFFS ? "playoff" : "regular-season"} player game logs`,
          nameGameLogRequest(season, seasonType),
          "PlayerGameLogs",
          GAME_LOG_COLUMNS,
        ),
      ),
      ...[REGULAR_SEASON, PLAYOFFS].map((seasonType) =>
        readPlayerStats(
          context,
          season,
          "teamGames",
          `${seasonType === PLAYOFFS ? "playoff" : "regular-season"} team game logs`,
          nameTeamGameLogRequest(season, seasonType),
          "LeagueGameLog",
          TEAM_GAME_COLUMNS,
        ),
      ),
    ]);
  }

  /**
   * A team's roster as the league last answered it, or null when it never has, and whether the
   * league's last read of it answered.
   * @param {RunContext} context
   * @param {number} season
   * @param {string} team
   * @returns {Promise<{ roster: RosterAnswer | null, isFresh: boolean }>}
   */
  async function readLeagueRoster(context, season, team) {
    const url = nameLeagueRosterRequest(team, season);
    let isFresh = true;
    const markStale = () => {
      isFresh = false;
    };
    const answer = await readStats(context, {
      season,
      name: "roster",
      label: `${team} roster`,
      url,
      table: "CommonTeamRoster",
      columns: ROSTER_COLUMNS,
      validate: (answer) =>
        validateRosterFeed(answer, "CommonTeamRoster", { season, now: context.now() }),
      onFailure: markStale,
    }).catch(() => {
      markStale();
      return null;
    });
    return {
      roster: answer && { answer, feed: "roster", key: nameStatsFeedKey(url, ROSTER_COLUMNS) },
      isFresh,
    };
  }

  /**
   * ESPN's roster of a team, written as the league's, or null when ESPN has no usable answer, lists
   * no one, or its players can't each be given a league id of her own.
   * @param {RunContext} context
   * @param {number} season
   * @param {string} team
   * @param {{ playerList: any, espnRosterBudget: RequestBudget }} reads
   * @returns {Promise<RosterAnswer | null>}
   */
  async function readEspnStandIn(context, season, team, { playerList, espnRosterBudget }) {
    const key = nameEspnRosterRequest(team, season);
    const roster = await readJobFeed(
      context,
      /** @type {ReturnType<typeof createFeedKeeper>} */ (keeper),
      {
        name: "espnRoster",
        key,
        label: `${season}'s ${team} ESPN roster`,
        validate: (answer) => validateSportsData(EspnRoster, answer),
        load: () =>
          fetchEspnRoster(
            countFeedReads(context.log.feeds, "espnRoster", espnRosterBudget.fetchImpl),
            team,
            season,
          ),
      },
    ).catch(() => null);
    if (!roster?.players.length) return null;
    const ids = await matchEspnPlayers(context, season, team, roster, playerList);
    return ids && { answer: describeEspnLeagueRoster(roster, ids), feed: "espnRoster", key };
  }

  /**
   * The league's id for each player on ESPN's roster of a team, or null, noting why, when matching
   * fails, which leaves the rest of the run to go on.
   * @param {RunContext} context
   * @param {number} season
   * @param {string} team
   * @param {import("./adapters/espn-roster.js").EspnRoster} roster
   * @param {any} playerList
   */
  async function matchEspnPlayers(context, season, team, roster, playerList) {
    const what = `Matching ${team}'s ${season} ESPN roster`;
    try {
      return await mapEspnPlayers(roster, {
        playerList,
        kept: await savedDocs.readDoc(context.docs, nameRosterKey(season, team)),
        lookup: context.identityLookup ?? null,
        recordIds: context.recordIds,
      });
    } catch (error) {
      noteFailure(context.failures, what, error);
      return null;
    }
  }

  /**
   * ESPN's stand-in for each team whose roster the league refused, by team. The teams go one at a
   * time, the one ESPN was read for longest ago first, so a team whose read keeps failing waits its
   * turn behind the others rather than taking the run's few reads each time.
   * @param {RunContext} context
   * @param {number} season
   * @param {string[]} refusedTeams
   * @param {any} playerList
   * @returns {Promise<Map<string, RosterAnswer | null>>}
   */
  async function readEspnStandIns(context, season, refusedTeams, playerList) {
    const espnKeeper = /** @type {ReturnType<typeof createFeedKeeper>} */ (keeper);
    const lastReads = await Promise.all(
      refusedTeams.map(async (team) => ({
        team,
        at: await espnKeeper.findLastReadTime("espnRoster", nameEspnRosterRequest(team, season)),
      })),
    );
    const espnRosterBudget = createRequestBudget(context.fetchImpl, ESPN_ROSTER_READS_PER_RUN);
    const standIns = new Map();
    for (const { team } of lastReads.toSorted(compareReadTimes))
      standIns.set(
        team,
        await readEspnStandIn(context, season, team, { playerList, espnRosterBudget }),
      );
    return standIns;
  }

  /**
   * Each team's roster answer: the league's while it answers, and otherwise, for the current
   * season, ESPN's where it stands in, or the league's kept answer, or null when neither has one.
   * @param {RunContext} context
   * @param {number} season
   * @param {{ isCurrent: boolean, playerListRead: Promise<any> }} reads
   * @returns {Promise<(RosterAnswer | null)[]>}
   */
  async function readRosters(context, season, { isCurrent, playerListRead }) {
    const leagueRosters = await Promise.all(
      TEAM_KEYS.map((team) => readLeagueRoster(context, season, team)),
    );
    const refusedTeams = TEAM_KEYS.filter((_, index) => !leagueRosters[index].isFresh);
    const playerList = isCurrent && refusedTeams.length > 0 ? await playerListRead : null;
    const standIns = playerList
      ? await readEspnStandIns(context, season, refusedTeams, playerList)
      : new Map();
    return TEAM_KEYS.map((team, index) => standIns.get(team) ?? leagueRosters[index].roster);
  }

  /**
   * Who is out on each team, kept only for a team that still plays this season, since a page shows
   * it only then, and read only while one does.
   * @param {RunContext} context
   * @param {any[] | null} series the season's series, or null for a past season
   */
  async function readOutFeeds(context, series) {
    const playing = TEAM_KEYS.map((team) => !!series && isStillPlaying(series, team));
    const byTeam = playing.some(Boolean) ? await readOutPlayers(context) : NO_TEAM_OUT;
    return TEAM_KEYS.map((team, index) =>
      playing[index] ? (byTeam[team] ?? NO_ONE_OUT) : NO_ONE_OUT,
    );
  }

  /**
   * @param {RunContext} context
   * @param {number} season
   * @param {{ rosterAnswers: (RosterAnswer | null)[], outPlayers: import("./injuries.js").OutPlayer[][], playerList: any }} answers
   * @param {import("../../../../shared/worker/basketball-season.js").StoreIds} ids
   * @returns {Promise<{ rosters: ReturnType<typeof describeRoster>[], isWhole: boolean }>}
   */
  async function saveRosters(context, season, { rosterAnswers, outPlayers, playerList }, ids) {
    const rosters = [];
    let isWhole = true;
    for (const [index, team] of TEAM_KEYS.entries()) {
      const rosterAnswer = rosterAnswers[index];
      const key = nameRosterKey(season, team);
      if (!rosterAnswer || !playerList) {
        isWhole = false;
        continue;
      }
      try {
        const roster = describeRoster({
          team,
          season,
          leagueRoster: rosterAnswer.answer,
          playerList,
          outPlayers: outPlayers[index],
          now: context.now(),
          kept: await savedDocs.readDoc(context.docs, key),
          ids,
          onPlayerFailure: (error, id) => {
            isWhole = false;
            noteFailure(context.failures, `Keeping ${team}'s ${season} roster player ${id}`, error);
          },
        });
        await saveDoc(context, key, roster);
        rosters.push(roster);
      } catch (error) {
        isWhole = false;
        noteFailure(context.failures, `Keeping ${team}'s ${season} roster`, error);
        await /** @type {ReturnType<typeof createFeedKeeper>} */ (keeper).rejectFeed(
          rosterAnswer.feed,
          rosterAnswer.key,
          error,
        );
      }
    }
    return { rosters, isWhole };
  }

  /**
   * Each team's leading scorers, into the season's record, from the averages its Roster shows, so
   * the two change together. A season the store keeps no record of yet gets them in the first run
   * after it does.
   * @param {RunContext} context
   * @param {number} season
   * @param {import("./season-averages.js").PlayerAverages[]} averages
   */
  async function saveLeaders({ docs, log }, season, averages) {
    const leaders = listLeaders(averages);
    let isChanged = false;
    await docs.update(nameSeasonPath(season), (/** @type {any} */ record) => {
      isChanged = !!record && !isSameJson(record.leaders, leaders);
      return isChanged ? { ...record, leaders } : null;
    });
    if (isChanged) addOne(log.saved, "seasons");
  }

  /**
   * @param {RunContext} context
   * @param {number} season
   * @param {any[]} answers
   * @param {import("../../../../shared/worker/basketball-season.js").StoreIds} ids
   */
  async function savePlayers(context, season, answers, ids) {
    const [totals, regularGames, playoffGames, teamRegularGames, teamPlayoffGames] = answers;
    const { ranks, players } = describeSeasonPlayers(
      { totals, regularGames, playoffGames, teamRegularGames, teamPlayoffGames },
      ids,
    );
    for (const [id, numbers] of players)
      await saveDoc(context, nameNumbersKey(season, id), numbers);
    await saveDoc(context, nameRanksKey(season), ranks);
    const averages = describeAveragesDoc(season, totals, ids);
    await saveDoc(context, nameAveragesKey(season), averages);
    await saveLeaders(context, season, averages.players);
    await saveDoc(
      context,
      nameOvertimesKey(season),
      describeOvertimes(season, [teamRegularGames, teamPlayoffGames], ids),
    );
  }

  /**
   * Saves a season's rosters, and its numbers once its stats feeds have answered, and says whether
   * every feed answered. A feed that doesn't answer leaves what it feeds as it was saved.
   * @param {RunContext} context
   * @param {number} season
   * @param {any[] | null} series the season's series, or null for a past season
   */
  async function updateSeason(context, season, series) {
    const failureCount = context.failures.length;
    /** @type {RequestBudgetExhausted | null} */
    let budgetStop = null;
    /** @type {typeof fetch} */
    const readWithBudget = async (input, init) => {
      try {
        return await context.fetchImpl(input, init);
      } catch (error) {
        if (error instanceof RequestBudgetExhausted) budgetStop = error;
        throw error;
      }
    };
    const reads = { ...context, fetchImpl: readWithBudget };
    await forgetOldTotals(season);
    const playerListRead = readStats(reads, {
      season,
      name: "playerList",
      label: "player list",
      url: namePlayerListRequest(season),
      table: "PlayerIndex",
      columns: PLAYER_LIST_COLUMNS,
      validate: (answer) =>
        validateRosterFeed(answer, "PlayerIndex", { season, now: context.now() }),
    }).catch(() => null);
    const [stats, rosterAnswers, outPlayers, playerList] = await Promise.all([
      readSeasonFeeds(reads, season).catch(() => null),
      readRosters(reads, season, { isCurrent: !!series, playerListRead }),
      readOutFeeds(reads, series),
      playerListRead,
    ]);
    const ids = await nameSeasonRecords(context.identityLookup ?? null, season, {
      stats,
      rosterAnswers,
    });
    const { rosters, isWhole } = await saveRosters(
      reads,
      season,
      { rosterAnswers, outPlayers, playerList },
      ids,
    );
    if (stats) await savePlayers(reads, season, stats, ids);
    if (rosters.length === TEAM_KEYS.length)
      await saveDoc(context, namePlayerIndexKey(season), indexRosters(season, rosters));
    const isComplete = !!stats && isWhole;
    if (!isComplete && budgetStop && context.failures.length === failureCount) throw budgetStop;
    return isComplete;
  }

  /**
   * Saves a filled season's list of players from the rosters the store keeps, when it has none, so
   * a season filled before the store kept the list gets one without reading the league again.
   * @param {RunContext} context
   * @param {number} season
   */
  async function indexKeptRosters(context, season) {
    if (await context.docs.read(namePlayerIndexKey(season))) return;
    const rosters = await Promise.all(
      TEAM_KEYS.map((team) => context.docs.read(nameRosterKey(season, team))),
    );
    if (rosters.every(Boolean))
      await saveDoc(context, namePlayerIndexKey(season), indexRosters(season, rosters));
  }

  /**
   * Fills the newest past season the store keeps that it hasn't filled.
   * @param {RunContext} context
   * @param {number} current
   */
  async function fillPastSeason(context, current) {
    const allFilled = describeAllFilled(current);
    if ((await context.storage.get(ALL_FILLED_KEY)) === allFilled) return;
    let hasPending = false;
    for (const season of await listPastSeasons(context.docs, current)) {
      if ((await context.storage.get(nameFilledKey(season))) === FILLED_WITH) {
        await indexKeptRosters(context, season);
        continue;
      }
      hasPending = true;
      if (
        await tryPastSeason(context, season, async () => {
          let isWhole = false;
          try {
            isWhole = await updateSeason(context, season, null);
            if (isWhole) await context.storage.put(nameFilledKey(season), FILLED_WITH);
            return isWhole;
          } finally {
            context.log.pastSeason = { season, isWhole };
          }
        })
      )
        return;
    }
    if (!hasPending) await context.storage.put(ALL_FILLED_KEY, allFilled);
  }

  /** @param {RunContext} context */
  async function keepPlayers(context) {
    keeper ??= createFeedKeeper({
      feeds: historyOnly
        ? Object.fromEntries(
            Object.entries(FEEDS).map(([name, feed]) => [
              name,
              {
                ...feed,
                maxAgeMs: name === "playerList" ? feed.maxAgeMs : Infinity,
                changesWithGames: false,
              },
            ]),
          )
        : FEEDS,
      now: context.now,
      storage: context.storage,
    });
    const current = await readCurrentSeason(context.docs.read);
    if (!Number.isInteger(current)) return;
    if (historyOnly) {
      await fillPastSeason(context, current);
      return;
    }
    const savedSeason = await context.docs.read(nameSeasonPath(current));
    await keeper.noteFinalCount(countFinals(await context.docs.read(nameSchedulePath(current))));
    await catchFailure(context.failures, `Keeping ${current}'s players`, () =>
      updateSeason(context, current, savedSeason?.series ?? []),
    );
  }

  /** @param {JobContext} context */
  function updateStore(context) {
    const log = createRunLog();
    return runWithStatus(context, {
      onlyWhenActive: historyOnly,
      statusKey: historyOnly ? "players-history/status" : STATUS_KEY,
      updateStore: (runContext) => keepPlayers({ ...runContext, log }),
      describeRun: async ({ storage }) => ({
        feeds: log.feeds,
        saved: log.saved,
        ...(historyOnly
          ? { pastSeason: log.pastSeason }
          : { leagueReads: (await storage.get(nameCountKey(LEAGUE_READS_COUNT))) ?? 0 }),
      }),
    });
  }

  return updateStore;
}

export function createPlayerJob() {
  const live = createPerStoreJob(RUN_DELAY_MS, createStoreUpdate);
  const history = createPerStoreJob(RUN_DELAY_MS, () => createStoreUpdate(true));
  return { ...live, updateHistory: history.updateStore };
}
