import { RequestBudgetExhausted } from "../../../../shared/worker/request-budget.js";
import { isSameJson } from "#shared/compare.js";
import {
  tryPastSeason,
  createPerStoreJob,
  createSavedDocs,
  listPastSeasons,
} from "../../../../shared/worker/background-job.js";
import { createFeedKeeper } from "../../../../shared/worker/feed-keeper.js";
import { nameReadsKey } from "../../../../shared/worker/game-details-job.js";
import {
  catchFailure,
  noteFailure,
  readJobFeed,
  runWithStatus,
} from "../../../../shared/worker/job-status.js";
import { readPlayerName } from "../../../../shared/worker/player-name.js";
import {
  EspnPlayerStats,
  EspnRoster,
  validateSportsData,
} from "../../../../shared/worker/sports-schema.js";
import { isPlayoffsOver, isStillPlaying } from "../../page/js/series.js";
import { listTeamCodes } from "../../page/js/teams.js";
import {
  countSeasonGames,
  describeGameLogs,
  describePlayerNumbers,
  describeRanks,
  listSeasonTotals,
  nameNumbersKey,
  nameRanksKey,
  readStatsTeam,
} from "./adapters/player.js";
import { isFinalBoxScore } from "./adapters/box-score.js";
import { fetchInjuries, listOutPlayers } from "./injuries.js";
import { namePlayerIndexKey } from "#shared/page-search.js";
import { nameOvertimesKey } from "../../page/js/search-pages.js";
import { describeOvertimes } from "./overtimes.js";
import { describeAveragesDoc, listLeaders, nameAveragesKey } from "./season-averages.js";
import { indexRosters } from "./player-index.js";
import { nameSchedulePath, nameSeasonPath } from "../../../../shared/page/store-path.js";
import { namePlayerIds } from "./store-ids.js";
import { readStoreId } from "../../../../shared/worker/basketball-season.js";
import { readCurrentSeason } from "../../../../shared/worker/store-reads.js";
import { describeRoster, nameRosterKey } from "./adapters/roster.js";
import {
  fetchEspnPlayerStats,
  fetchEspnRoster,
  nameEspnRosterRequest,
  nameEspnStatsRequest,
} from "./adapters/espn-roster.js";
import { listStoredGames, nameGameDetailsKey } from "./store-docs.js";

// Keeps what player and roster sheets show, and the list of players search finds, so a tap reads
// only the store. Each run reads only the ESPN feeds that may have changed: every player's
// regular-season totals, in one whole-league read, as a game ends, each team's roster every few
// hours until the finals are decided, and the injury report, once for the whole league, every hour
// while a team still plays. Each player's games come from the box scores the game-details job
// keeps for each final, so her last game reads the same as its game sheet and costs no read of its
// own. From these it saves only the documents that changed: each team's roster, each player's
// numbers, and the season's ranked numbers, which go after them, so a season that has them is
// whole, every player's averages, for her team's Roster, and with them each team's leading scorers
// in the season's record, the finals that went to overtime, for search, and, once the store keeps
// every team's roster, the season's list of players. Each player is kept under the store's id for
// her, which ESPN's id for her is tied to as she's first seen. Live runs report in
// `players/status`.
// A separate historical run fills one past season at a time, newest first, from ESPN's totals and
// the box scores kept for it, and reports its active work in `players-history/status`. ESPN keeps
// no roster of a past season, so a past season keeps the rosters saved for it. A completed season
// is read again only when the documents it was filled with change.

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const RUN_DELAY_MS = 5 * MINUTE_MS;
export const PLAYER_JOB = "players";

const FEEDS = {
  totals: { maxAgeMs: 6 * HOUR_MS, changesWithGames: true },
  roster: { maxAgeMs: 6 * HOUR_MS, changesWithGames: false },
  out: { maxAgeMs: HOUR_MS, changesWithGames: false },
};

// A past season's feeds are kept for good, since nothing in them changes once it's over.
const HISTORY_FEEDS = Object.fromEntries(
  Object.entries(FEEDS).map(([name, feed]) => [
    name,
    { ...feed, maxAgeMs: Infinity, changesWithGames: false },
  ]),
);

// A team no one reads the report for, or whose report didn't answer, has no one out.
/** @type {import("./injuries.js").OutPlayer[]} */
const NO_ONE_OUT = [];
/** @type {Record<string, import("./injuries.js").OutPlayer[]>} */
const NO_TEAM_OUT = {};

/** @typedef {import("../../../../shared/worker/season-store.js").JobContext} JobContext */
/** @typedef {import("./adapters/espn-roster.js").EspnRoster} EspnRosterAnswer */
/** @typedef {import("./adapters/espn-roster.js").EspnPlayerStats} EspnPlayerStatsAnswer */
/** @typedef {import("../../page/js/games-view.js").Game} Game */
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

export const FILLED_PREFIX = "filled:";

/** @param {number} season */
const nameFilledKey = (season) => `${FILLED_PREFIX}${season}`;
// What a filled season was kept with, its sources and the documents saved from them, so one
// filled with fewer is filled again.
const FILLED_WITH = "espn-totals box-scores averages overtimes";
// A season filled from the league's own feeds counts as filled: the league counted each player's
// numbers exactly, where ESPN's totals are its averages multiplied back, and the league's rosters
// are the only ones a past season has.
const LEAGUE_FILLED_WITH =
  "PLAYER_ID PLAYER_NAME GP MIN PTS REB AST STL BLK TOV FGM FGA FG3M FG3A FTM FTA TEAM_ID GAME_ID GAME_DATE WL PLUS_MINUS averages";
const FILLED_MARKERS = new Set([FILLED_WITH, LEAGUE_FILLED_WITH]);
// Says every past season was filled, and has its list of players, while this one was current, so
// a run lists the store's seasons again only once the store moves on, which makes the current
// season a past one, or the sheets come to read more.
export const ALL_FILLED_KEY = "allFilled";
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

/**
 * Every player's totals in a season before its first regular-season game ends: none, which ESPN
 * answers with no list at all.
 * @param {number} season
 * @returns {EspnPlayerStatsAnswer}
 */
const describeNoTotals = (season) => ({ season, pages: 0, players: [] });

/**
 * Throws unless an answer of ESPN's lists the season it was asked for.
 * @param {{ season: number | null }} answer
 * @param {number} season
 */
function requireSeason(answer, season) {
  if (answer.season !== season) throw new Error(`ESPN answered for a season other than ${season}`);
}

/**
 * Each team's player by the letters of her name, from the rosters the store keeps, with her
 * number, so a player the totals name finds the one the store has.
 * @param {(any | null)[]} keptRosters
 */
function indexKeptNumbers(keptRosters) {
  /** @type {Map<string, string>} */
  const numbers = new Map();
  for (const roster of keptRosters)
    for (const player of roster?.players ?? [])
      if (player.number) numbers.set(`${roster.team} ${readPlayerName(player)}`, player.number);
  return numbers;
}

/**
 * Each player a season's reads name, by ESPN's id, with the facts that tell her apart: her team
 * and number, and her birthday where her roster gives it. A roster's facts go last, so they win.
 * @param {EspnPlayerStatsAnswer | null} stats
 * @param {{ team: string, roster: EspnRosterAnswer }[]} espnRosters
 * @param {(any | null)[]} keptRosters the season's rosters the store keeps
 * @returns {import("./store-ids.js").SourcePlayer[]}
 */
function listSeasonPlayers(stats, espnRosters, keptRosters) {
  const keptNumbers = indexKeptNumbers(keptRosters);
  const statsPlayers = (stats?.players ?? []).map((player) => {
    const team = readStatsTeam(player);
    const number = team ? keptNumbers.get(`${team} ${readPlayerName(player)}`) : undefined;
    return {
      id: player.id,
      name: { firstName: player.firstName, lastName: player.lastName },
      facts: { ...(team && { team }), ...(number && { number }) },
    };
  });
  const rosterPlayers = espnRosters.flatMap(({ team, roster }) =>
    roster.players.map((player) => ({
      id: player.id,
      name: { firstName: player.firstName, lastName: player.lastName },
      facts: {
        team,
        ...(player.jersey && { number: player.jersey }),
        ...(player.birthday && { birthdate: player.birthday }),
      },
    })),
  );
  return [...statsPlayers, ...rosterPlayers];
}

/**
 * Whether each team's kept roster is the season's last: once the finals are decided, ESPN's
 * roster lists the next season's players and coach, so a roster the store keeps stays as it was.
 * @param {any[] | null} series the season's series, or null for a past season
 * @param {(any | null)[]} keptRosters by team, in the order of the season's teams
 */
const listSettledRosters = (series, keptRosters) => {
  const isOver = series !== null && isPlayoffsOver(series);
  return keptRosters.map((roster) => isOver && !!roster);
};

/**
 * Each team's ESPN roster to save. One that lists no one, as ESPN's does in the off-season, stands
 * only for a team the store keeps no roster of, so it never empties one the store keeps.
 * @param {(EspnRosterAnswer | null)[]} espnRosters by team, in the order of the season's teams
 * @param {(any | null)[]} keptRosters by team, in the order of the season's teams
 */
const listRostersToSave = (espnRosters, keptRosters) =>
  espnRosters.map((roster, index) =>
    roster?.players.length || !keptRosters[index] ? roster : null,
  );

/**
 * Each player's earliest first season on any of the rosters, or in the debuts known from others,
 * by the store's id.
 * @param {(any | null)[]} keptRosters
 * @param {Map<string, number>} [earlier]
 */
function indexDebuts(keptRosters, earlier = new Map()) {
  const debuts = new Map(earlier);
  for (const roster of keptRosters)
    for (const { id, debut } of roster?.players ?? []) {
      const known = debuts.get(id);
      if (debut != null && (known === undefined || debut < known)) debuts.set(id, debut);
    }
  return debuts;
}

/**
 * The store's ids of every player who has played this season.
 * @param {EspnPlayerStatsAnswer | null} stats
 * @param {Map<string, string>} ids the store's id for each of ESPN's players
 */
const listPlayed = (stats, ids) =>
  new Set(
    (stats?.players ?? [])
      .filter((player) => player.games > 0)
      .map((player) => /** @type {string} */ (ids.get(player.id))),
  );

/** @typedef {{ read: any, boxScore: any }} KeptBoxScore */

/**
 * Whether a final's box score a run kept still stands: final, and kept since the game-details job
 * last read the game, since a final box score changes only by a read that job records.
 * @param {KeptBoxScore | undefined} kept
 * @param {any} read the game-details job's record of its reads of the game, or null
 * @returns {kept is KeptBoxScore}
 */
const isKeptFinal = (kept, read) =>
  kept !== undefined && isFinalBoxScore(kept.boxScore) && isSameJson(kept.read, read);

/**
 * A final's box score as the store keeps it, or the one a run kept while that still stands.
 * @param {RunContext} context
 * @param {string} id the store's id for the game
 * @param {{ read: any, kept: KeptBoxScore | undefined }} known the game-details job's record of its
 *   reads of the game, and the box score the last run kept
 * @returns {Promise<KeptBoxScore>}
 */
async function readFinalBoxScore(context, id, { read, kept }) {
  if (isKeptFinal(kept, read)) return kept;
  const details = await context.docs.read(nameGameDetailsKey(id));
  return { read, boxScore: details?.boxScore ?? null };
}

/** One store's update, with what it keeps between runs while it stays in memory. */
function createStoreUpdate(historyOnly = false) {
  /** @type {ReturnType<typeof createFeedKeeper> | null} */
  let keeper = null;
  const savedDocs = createSavedDocs();

  /** @type {{ season: number, games: Map<string, KeptBoxScore> } | null} */
  let keptBoxScores = null;

  /** @type {{ season: number, debuts: Map<string, number> } | null} */
  let pastDebuts = null;

  const readKeeper = () => /** @type {ReturnType<typeof createFeedKeeper>} */ (keeper);

  /**
   * @param {RunContext} context
   * @param {string} key
   * @param {any} doc
   */
  async function saveDoc({ docs, log }, key, doc) {
    if (await savedDocs.saveDoc(docs, key, doc)) addOne(log.saved, key.split("/")[0]);
  }

  /**
   * Each counted final's box score the store keeps, by the store's id for the game. The last run's
   * box score of a final is reused while it was final and the game-details job hasn't read the game
   * since. Any other is read again each run, since a sheet's read can save one the job gave up on.
   * @param {RunContext} context
   * @param {number} season
   * @param {Game[]} games
   */
  async function readBoxScores(context, season, games) {
    const finals = games.filter((game) => game.state === "final" && !game.allStar);
    const reads = (await context.storage.get(nameReadsKey(season))) ?? {};
    const kept = keptBoxScores?.season === season ? keptBoxScores.games : new Map();
    const ids = finals.map((game) => game.id);
    const boxScores = await Promise.all(
      ids.map((id) =>
        readFinalBoxScore(context, id, { read: reads[id] ?? null, kept: kept.get(id) }),
      ),
    );
    keptBoxScores = { season, games: new Map(ids.map((id, index) => [id, boxScores[index]])) };
    return new Map(ids.map((id, index) => [id, boxScores[index].boxScore]));
  }

  /**
   * Every player's regular-season totals in a season, or null when ESPN hasn't answered.
   * @param {RunContext} context
   * @param {number} season
   * @returns {Promise<EspnPlayerStatsAnswer | null>}
   */
  const readTotals = (context, season) =>
    readJobFeed(context, readKeeper(), {
      name: "totals",
      key: nameEspnStatsRequest(season, 1),
      label: `${season}'s regular-season totals`,
      validate: (answer) => requireSeason(validateSportsData(EspnPlayerStats, answer), season),
      load: () =>
        fetchEspnPlayerStats(
          countFeedReads(context.log.feeds, "totals", context.fetchImpl),
          season,
        ),
    }).catch(() => null);

  /**
   * A team's roster for the season as ESPN answers it, or null when it hasn't.
   * @param {RunContext} context
   * @param {number} season
   * @param {string} team
   * @returns {Promise<EspnRosterAnswer | null>}
   */
  const readRoster = (context, season, team) =>
    readJobFeed(context, readKeeper(), {
      name: "roster",
      key: nameEspnRosterRequest(team, season),
      label: `${season}'s ${team} roster`,
      validate: (answer) => requireSeason(validateSportsData(EspnRoster, answer), season),
      load: () =>
        fetchEspnRoster(
          countFeedReads(context.log.feeds, "roster", context.fetchImpl),
          team,
          season,
        ),
    }).catch(() => null);

  /**
   * Who ESPN lists as out on each team today, and why, or no one when ESPN hasn't answered.
   * @param {RunContext} context
   */
  const readOutPlayers = (context) =>
    readJobFeed(context, readKeeper(), {
      name: "out",
      key: "league",
      label: "the injury report",
      load: async () =>
        listOutPlayers(
          await fetchInjuries(countFeedReads(context.log.feeds, "out", context.fetchImpl), null),
        ),
    }).catch(() => NO_TEAM_OUT);

  /**
   * Who is out on each team, kept only for a team that still plays this season, since a page shows
   * it only then, and read only while one does.
   * @param {RunContext} context
   * @param {string[]} teams the season's teams
   * @param {any[]} series the season's series
   */
  async function readOutFeeds(context, teams, series) {
    const playing = teams.map((team) => isStillPlaying(series, team));
    const byTeam = playing.some(Boolean) ? await readOutPlayers(context) : NO_TEAM_OUT;
    return teams.map((team, index) => (playing[index] ? (byTeam[team] ?? NO_ONE_OUT) : NO_ONE_OUT));
  }

  /**
   * @param {RunContext} context
   * @param {number} season
   * @param {string[]} teams the season's teams
   */
  const readKeptRosters = (context, season, teams) =>
    Promise.all(teams.map((team) => savedDocs.readDoc(context.docs, nameRosterKey(season, team))));

  /**
   * Every team's roster the store keeps from each season before this one.
   * @param {RunContext} context
   * @param {number} season
   */
  async function readPastRosters(context, season) {
    const seasons = await listPastSeasons(context.docs, season);
    const rosters = await Promise.all(
      seasons.map((past) => readKeptRosters(context, past, listTeamCodes(past))),
    );
    return rosters.flat();
  }

  /**
   * Each player's first season from the rosters the store keeps from before this one, read once
   * for each current season, since only the current season's rosters are saved.
   * @param {RunContext} context
   * @param {number} season
   */
  async function readPastDebuts(context, season) {
    if (pastDebuts?.season !== season)
      pastDebuts = { season, debuts: indexDebuts(await readPastRosters(context, season)) };
    return pastDebuts.debuts;
  }

  /**
   * Saves each team's roster ESPN answered for the current season, and says whether every team's
   * was saved.
   * @param {RunContext} context
   * @param {number} season
   * @param {object} reads
   * @param {string[]} reads.teams the season's teams
   * @param {(EspnRosterAnswer | null)[]} reads.espnRosters by team, in the order of `teams`
   * @param {(any | null)[]} reads.keptRosters by team, in the order of `teams`
   * @param {boolean[]} reads.settled by team, whether its kept roster is the season's last
   * @param {import("./injuries.js").OutPlayer[][]} reads.outPlayers by team
   * @param {Map<string, string>} reads.ids the store's id for each of ESPN's players
   * @param {Map<string, number>} reads.debuts
   * @param {Set<string>} reads.played
   */
  async function saveRosters(
    context,
    season,
    { teams, espnRosters, keptRosters, settled, outPlayers, ids, debuts, played },
  ) {
    const rosters = [];
    let isWhole = true;
    for (const [index, team] of teams.entries()) {
      const espnRoster = espnRosters[index];
      if (!espnRoster) {
        if (!settled[index]) isWhole = false;
        continue;
      }
      try {
        const roster = describeRoster({
          team,
          season,
          espnRoster,
          ids,
          debuts,
          played,
          outPlayers: outPlayers[index],
          now: context.now(),
          kept: keptRosters[index],
          onPlayerFailure: (error, id) => {
            isWhole = false;
            noteFailure(context.failures, `Keeping ${team}'s ${season} roster player ${id}`, error);
          },
        });
        await saveDoc(context, nameRosterKey(season, team), roster);
        rosters.push(roster);
      } catch (error) {
        isWhole = false;
        noteFailure(context.failures, `Keeping ${team}'s ${season} roster`, error);
        await readKeeper().rejectFeed("roster", nameEspnRosterRequest(team, season), error);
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
   * @param {import("./season-averages.js").PlayerAverages[]} leaders
   */
  async function saveLeaders({ docs, log }, season, leaders) {
    let isChanged = false;
    await docs.update(nameSeasonPath(season), (/** @type {any} */ record) => {
      isChanged = !!record && !isSameJson(record.leaders, leaders);
      return isChanged ? { ...record, leaders } : null;
    });
    if (isChanged) addOne(log.saved, "seasons");
  }

  /**
   * Saves each player's numbers, then the season's ranked numbers, every player's averages, and
   * the leaders, and says whether every counted final had a box score to read her games from.
   * @param {RunContext} context
   * @param {number} season
   * @param {object} reads
   * @param {string[]} reads.teams the season's teams
   * @param {EspnPlayerStatsAnswer} reads.stats
   * @param {Game[]} reads.games
   * @param {Map<string, any>} reads.boxScores
   * @param {Map<string, string>} reads.ids the store's id for each of ESPN's players
   */
  async function savePlayers(context, season, { teams, stats, games, boxScores, ids }) {
    const { isWhole, logs } = describeGameLogs(games, boxScores);
    const players = listSeasonTotals(
      stats.players,
      (espnId) => /** @type {string} */ (ids.get(espnId)),
    );
    const byId = new Map(players.map((each) => [each.id, each]));
    for (const id of new Set([...byId.keys(), ...logs.keys()])) {
      const player = byId.get(id);
      const numbers = describePlayerNumbers({
        name: player ? { firstName: player.firstName, lastName: player.lastName } : null,
        totals: player?.totals ?? null,
        log: logs.get(id) ?? null,
      });
      await saveDoc(context, nameNumbersKey(season, id), numbers);
    }
    await saveDoc(
      context,
      nameRanksKey(season),
      describeRanks(
        players.map(({ totals }) => totals),
        countSeasonGames(games),
      ),
    );
    const averages = describeAveragesDoc(season, players);
    await saveDoc(context, nameAveragesKey(season), averages);
    await saveLeaders(context, season, listLeaders(averages.players, teams));
    return isWhole;
  }

  /**
   * Saves a season's rosters, while it's current, its overtimes, and its numbers once ESPN's totals
   * have answered, and says whether it saved everything whole. A feed that doesn't answer
   * leaves what it feeds as it was saved.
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
    const isCurrent = series !== null;
    const teams = listTeamCodes(season);
    const keptRosters = await readKeptRosters(context, season, teams);
    const settled = listSettledRosters(series, keptRosters);
    const games = await listStoredGames(context.docs.read, season);
    const isBeforeFirstFinal = isCurrent && !countSeasonGames(games);
    const [stats, answers, outPlayers] = await Promise.all([
      isBeforeFirstFinal ? describeNoTotals(season) : readTotals(reads, season),
      Promise.all(
        teams.map((team, index) =>
          isCurrent && !settled[index] ? readRoster(reads, season, team) : null,
        ),
      ),
      isCurrent ? readOutFeeds(reads, teams, series) : teams.map(() => NO_ONE_OUT),
    ]);
    const espnRosters = listRostersToSave(answers, keptRosters);
    const boxScores = await readBoxScores(context, season, games);
    const answeredRosters = teams.flatMap((team, index) => {
      const roster = espnRosters[index];
      return roster ? [{ team, roster }] : [];
    });
    const seasonPlayers = listSeasonPlayers(stats, answeredRosters, keptRosters);
    const named = await namePlayerIds(context.recordIds, season, seasonPlayers);
    const ids = new Map(
      seasonPlayers.map(({ id }) => [String(id), readStoreId(named, "player", id)]),
    );
    const rostersWhole = isCurrent
      ? await saveCurrentRosters(reads, season, {
          teams,
          espnRosters,
          keptRosters,
          settled,
          outPlayers,
          ids,
          played: listPlayed(stats, ids),
        })
      : true;
    await saveDoc(context, nameOvertimesKey(season), describeOvertimes(season, games, boxScores));
    const isWhole = stats
      ? await savePlayers(reads, season, { teams, stats, games, boxScores, ids })
      : false;
    const isComplete = isWhole && rostersWhole;
    if (!isComplete && budgetStop && context.failures.length === failureCount) throw budgetStop;
    return isComplete;
  }

  /**
   * Saves the current season's rosters, and, once the store keeps every team's, saved now or
   * before, its list of players, and says whether every team's roster was saved.
   * @param {RunContext} context
   * @param {number} season
   * @param {object} reads
   * @param {string[]} reads.teams the season's teams
   * @param {(EspnRosterAnswer | null)[]} reads.espnRosters
   * @param {(any | null)[]} reads.keptRosters
   * @param {boolean[]} reads.settled
   * @param {import("./injuries.js").OutPlayer[][]} reads.outPlayers
   * @param {Map<string, string>} reads.ids
   * @param {Set<string>} reads.played
   */
  async function saveCurrentRosters(context, season, reads) {
    const debuts = reads.espnRosters.some(Boolean)
      ? indexDebuts(reads.keptRosters, await readPastDebuts(context, season))
      : new Map();
    const { rosters, isWhole } = await saveRosters(context, season, { ...reads, debuts });
    const savedRosters = new Map(rosters.map((roster) => [roster.team, roster]));
    const keptRosters = reads.teams.map(
      (team, index) => savedRosters.get(team) ?? reads.keptRosters[index],
    );
    if (keptRosters.every(Boolean))
      await saveDoc(context, namePlayerIndexKey(season), indexRosters(season, keptRosters));
    return isWhole;
  }

  /**
   * Saves a filled season's list of players from the rosters the store keeps, when it has none, so
   * a season filled before the store kept the list gets one without another read.
   * @param {RunContext} context
   * @param {number} season
   */
  async function indexKeptRosters(context, season) {
    if (await context.docs.read(namePlayerIndexKey(season))) return;
    const rosters = await Promise.all(
      listTeamCodes(season).map((team) => context.docs.read(nameRosterKey(season, team))),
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
      if (FILLED_MARKERS.has(await context.storage.get(nameFilledKey(season)))) {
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
      feeds: historyOnly ? HISTORY_FEEDS : FEEDS,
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
      statusKey: historyOnly ? "players-history/status" : "players/status",
      updateStore: (runContext) => keepPlayers({ ...runContext, log }),
      describeRun: async () => ({
        feeds: log.feeds,
        saved: log.saved,
        ...(historyOnly && { pastSeason: log.pastSeason }),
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
