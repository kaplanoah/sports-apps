import {
  createIdentityLookup,
  createRecordIds,
  LEAGUE_RECORD_IDS,
} from "../../../shared/worker/identity.js";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createDeferred } from "../../../tests/deferred.js";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { LEAGUE_STORE_IDS } from "../../../shared/worker/basketball-season.js";
import { isStillPlaying } from "../page/js/series.js";
import { TEAMS } from "../page/js/teams.js";
import { createPlayerServer } from "../worker/src/player.js";
import {
  PLAYOFFS,
  REGULAR_SEASON,
  TOTALS_FEED_COLUMNS,
  nameGameLogRequest,
  nameRanksKey,
  nameNumbersKey,
  nameTeamGameLogRequest,
  nameTotalsRequest,
} from "../worker/src/adapters/player.js";
import { namePlayerIndexKey } from "#shared/page-search.js";
import { createPlayerJob, ESPN_ROSTER_READS_PER_RUN, FEEDS } from "../worker/src/player-updater.js";
import { addTurnovers, joinGameLogs } from "./player-fixtures.js";
import { nameInjuriesRequest } from "../worker/src/injuries.js";
import { createRosterServer } from "../worker/src/roster.js";
import {
  createRosterReader,
  nameLeagueRosterRequest,
  namePlayerListRequest,
  nameRosterKey,
} from "../worker/src/adapters/roster.js";
import {
  nameFeedKey,
  createFeedKeeper,
  FAILED_FEED_WAIT_MS,
} from "../../../shared/worker/feed-keeper.js";
import { createDocs, createJobStorage } from "../../../tests/job-context.js";
import { findTeamLeaders } from "../page/js/team-view.js";
import { SeasonStore } from "../worker/src/store.js";
import { createDurableObjectContext } from "../../../tests/durable-object-context.js";
import { isMintedId } from "../../../shared/page/store-path.js";
import { nameEspnRosterRequest } from "../worker/src/adapters/espn-roster.js";
import { ESPN_VENDOR } from "../../../shared/worker/espn-adapter.js";

// Every player's totals and every team's games as the league answered the morning after the
// Liberty's last game, with the game logs of a few players standing in for every player's, beside
// the rosters recorded that morning and ESPN's injury report of a few days later.
const PLAYERS = JSON.parse(
  readFileSync(`${import.meta.dirname}/fixtures/2026-10-06-players.json`, "utf8"),
);
const ROSTERS = JSON.parse(
  readFileSync(`${import.meta.dirname}/fixtures/2026-10-06-league-rosters.json`, "utf8"),
);
const INJURIES = JSON.parse(
  readFileSync(`${import.meta.dirname}/fixtures/2026-10-11-espn-injuries.json`, "utf8"),
);
// Every team's roster as ESPN answered it on December 16.
const ESPN_ROSTERS = JSON.parse(
  readFileSync(`${import.meta.dirname}/fixtures/2026-12-16-espn-rosters.json`, "utf8"),
);
const NOW = Date.parse(ROSTERS.recordedAt);
const MINUTE_MS = 60 * 1000;
const STEWART = "1627668";
const SABALLY = "1630149";
const FIEBICH = "1630142";
const BALOGUN = "1641663";
const IONESCU = "1629477";
const STATS_FEEDS = 5;
const TEAM_COUNT = Object.keys(TEAMS).length;
const STATUS_KEY = "players/status";

/** @param {Record<string, number>} counts */
const sumCounts = (counts) => Object.values(counts).reduce((sum, count) => sum + count, 0);

test("historical players and rosters fill incrementally across restarts within their request budget", async () => {
  const { createRequestBudget, HISTORY_REQUESTS_PER_RUN } =
    await import("../../../shared/worker/request-budget.js");
  const { docs, storage, league } = createRun();
  const expiryStepMs = 5 * MINUTE_MS;
  await createFeedKeeper({ feeds: {}, storage, now: () => NOW }).noteFinalCount(0);
  for (let attempt = 0; attempt < 7; attempt += 1) {
    const before = league.requests.length;
    const budget = createRequestBudget(league.fetchImpl, HISTORY_REQUESTS_PER_RUN);
    await createPlayerJob().updateHistory({
      docs,
      storage,
      env: {},
      recordIds: LEAGUE_RECORD_IDS,
      now: () => NOW + attempt * expiryStepMs,
      fetchImpl: budget.fetchImpl,
      remainingRequests: budget.remaining,
      createLoadSnapshot: () => async () => null,
    });
    const issued = league.requests.length - before;
    assert.ok(issued <= HISTORY_REQUESTS_PER_RUN);
    if (issued) {
      const status = docs.stored.get("players-history/status");
      assert.equal(status.requests, issued);
      assert.equal(sumCounts(status.feeds), issued);
    }
    assert.equal(docs.stored.get("players-history/status").lastFailure, null);
    assert.equal(Object.hasOwn(docs.stored.get("players-history/status"), "leagueReads"), false);
    await createFeedKeeper({
      feeds: {},
      storage,
      now: () => NOW + (attempt + 1) * expiryStepMs,
    }).noteFinalCount(attempt + 1);
  }
  assert.ok(await storage.get("filled:2025"));
  assert.ok(docs.stored.get(nameRanksKey(2025)));
  assert.ok(docs.stored.get(nameRosterKey(2025, "NYL")));
  assert.ok(docs.stored.get(nameNumbersKey(2025, STEWART)));
  assert.ok(league.requests.every((url) => new URL(url).searchParams.get("Season") === "2025"));
  assert.equal(new Set(league.requests).size, league.requests.length);
});

// The current season's feeds carry turnovers, and the past season's are as the fixture recorded
// them, without.
/**
 * @param {number} season
 * @param {any} answer
 */
const withSeasonColumns = (season, answer) => (season === 2026 ? addTurnovers(answer) : answer);

const EMPTY_ROSTER = {
  resultSets: [
    { name: "CommonTeamRoster", headers: ["PLAYER_ID"], rowSet: [] },
    { name: "Coaches", headers: ["COACH_TYPE"], rowSet: [] },
  ],
};

/**
 * The league's answers, by request: every team has a roster, the recorded or an empty one, and
 * ESPN has its injury report.
 */
function listAnswers() {
  /** @type {Record<string, any>} */
  const answers = {};
  for (const season of [2025, 2026]) {
    answers[nameTotalsRequest(season)] = withSeasonColumns(season, PLAYERS.totals[season]);
    answers[namePlayerListRequest(season)] = ROSTERS.playerList;
    for (const seasonType of [REGULAR_SEASON, PLAYOFFS]) {
      answers[nameTeamGameLogRequest(season, seasonType)] =
        PLAYERS.teamGames[`${season}:${seasonType}`];
      answers[nameGameLogRequest(season, seasonType)] = withSeasonColumns(
        season,
        joinGameLogs(PLAYERS.gameLogs, season, seasonType),
      );
    }
    for (const team of Object.keys(TEAMS))
      answers[nameLeagueRosterRequest(team, season)] =
        ROSTERS.rosters[`${team}:${season}`] ?? EMPTY_ROSTER;
  }
  for (const [key, games] of Object.entries(PLAYERS.gameLogs)) {
    const [id, season, seasonType] = key.split(":");
    answers[nameGameLogRequest(Number(season), seasonType, id)] = withSeasonColumns(
      Number(season),
      games,
    );
  }
  answers[nameInjuriesRequest()] = INJURIES.report;
  return answers;
}

/** @param {Record<string, any>} answers */
function createLeagueFetch(answers) {
  /** @type {string[]} */
  const requests = [];
  /** @param {string} url */
  const fetchImpl = async (url) => {
    requests.push(url);
    return url in answers
      ? new Response(JSON.stringify(answers[url]))
      : new Response("Not found", { status: 404 });
  };
  return { requests, fetchImpl };
}

// The season's record keeps only its playoff games, and its schedule every game.
const FINAL_GAME = { id: "1", round: null, state: "final" };

/**
 * A store whose current season is 2026, with 2025 kept from before, and the job that keeps its
 * players, run as the store runs it.
 * @param {{ series?: any[], answers?: Record<string, any>, job?: ReturnType<typeof createPlayerJob>, identityLookup?: any }} [options]
 */
function createRun({
  series = [],
  answers = listAnswers(),
  job = createPlayerJob(),
  identityLookup = null,
} = {}) {
  const docs = createDocs({
    "live/current": { season: 2026 },
    "seasons/2026": { year: 2026, games: [], series },
    "schedules/2026": { year: 2026, games: [FINAL_GAME] },
    "seasons/2025": { year: 2025, games: [], series: [] },
  });
  const storage = createJobStorage();
  const league = createLeagueFetch(answers);
  const clock = { now: NOW };
  /** @type {Record<string, string>[]} */
  const feedFailures = [];
  const runJob = async () => {
    const context = {
      docs,
      storage,
      createLoadSnapshot: () => async () => null,
      env: {},
      recordIds: identityLookup ? createRecordIds(identityLookup, "wnba") : LEAGUE_RECORD_IDS,
      fetchImpl: league.fetchImpl,
      now: () => clock.now,
      identityLookup,
    };
    await job.updateStore({
      ...context,
      saveFeedFailures: async (/** @type {Record<string, string>} */ failures) => {
        feedFailures.push(failures);
      },
    });
    await job.updateHistory(context);
  };
  /** @param {number} minutes */
  const wait = (minutes) => {
    clock.now += minutes * MINUTE_MS;
  };
  /** @param {number} count */
  const endGames = async (count) => {
    const schedule = docs.stored.get("schedules/2026");
    const games = Array.from({ length: count }, (_, index) => ({
      id: String(index),
      round: null,
      state: "final",
    }));
    docs.stored.set("schedules/2026", { ...schedule, games });
  };
  return { docs, storage, league, feedFailures, runJob, wait, endGames };
}

/** @param {any} docs */
const readFromStore = (docs) => (/** @type {string} */ key) => docs.read(key);

/**
 * A player's sheet as the Worker answers it, from the store when `docs` is given, or from the
 * league.
 * @param {string} query
 * @param {{ docs?: any, answers?: Record<string, any> }} [options]
 */
async function askForPlayer(query, { docs, answers = listAnswers() } = {}) {
  const { requests, fetchImpl } = createLeagueFetch(answers);
  const rosters = createRosterServer({ recordIds: LEAGUE_RECORD_IDS, fetchImpl, now: () => NOW });
  const response = await createPlayerServer({
    recordIds: LEAGUE_RECORD_IDS,
    loadRoster: rosters.loadRoster,
    fetchImpl,
    now: () => NOW,
  }).servePlayer(
    new URL(`https://wnba.test/player?${query}`),
    docs ? readFromStore(docs) : async () => null,
  );
  return { status: response.status, body: await response.json(), requests };
}

/**
 * @param {string} query
 * @param {{ docs?: any }} [options]
 */
async function askForRoster(query, { docs } = {}) {
  const { requests, fetchImpl } = createLeagueFetch(listAnswers());
  const response = await createRosterServer({
    recordIds: LEAGUE_RECORD_IDS,
    fetchImpl,
    now: () => NOW,
  }).serveRoster(
    new URL(`https://wnba.test/roster?${query}`),
    docs ? readFromStore(docs) : async () => null,
  );
  return { status: response.status, body: await response.json(), requests };
}

test("a player's sheet from the store is the one the league's feeds make, and reads nothing from the league", async () => {
  const { docs, runJob } = createRun();
  await runJob();

  for (const id of [STEWART, FIEBICH, SABALLY, BALOGUN]) {
    const query = `id=${id}&team=NYL&season=2026`;
    const fromStore = await askForPlayer(query, { docs });
    const fromLeague = await askForPlayer(query);
    assert.equal(fromStore.status, 200);
    assert.deepEqual(fromStore.body, fromLeague.body);
    assert.deepEqual(fromStore.requests, []);
  }
});

/** @param {any} numbers */
const readAverages = (numbers) => [numbers.points, numbers.rebounds, numbers.assists];

test("a player's Roster averages, her team's leading scorers, and her sheet show the same numbers, from one read of the season's totals", async () => {
  const { docs, runJob } = createRun();
  await runJob();

  const averages = docs.stored.get("averages/2026").players;
  const liberty = findTeamLeaders(docs.stored.get("seasons/2026"), "NYL");
  assert.equal(liberty.length, 5);
  assert.ok(liberty.some((leader) => String(leader.id) === STEWART));
  for (const leader of liberty) {
    const sheet = (await askForPlayer(`id=${leader.id}&team=NYL&season=2026`, { docs })).body;
    const onRoster = averages.find((/** @type {any} */ player) => player.id === leader.id);
    const { games, averages: onSheet } = sheet.regularSeason;
    assert.deepEqual(readAverages(onRoster), readAverages(onSheet), leader.lastName);
    assert.deepEqual(readAverages(leader), readAverages(onSheet), leader.lastName);
    assert.deepEqual([onRoster.games, leader.games], [games, games], leader.lastName);
  }
});

/**
 * The season's totals with one more game for a player, in which she scored `points`.
 * @param {any} answer
 * @param {string} id
 * @param {number} points
 */
const addGame = (answer, id, points) => ({
  ...answer,
  resultSets: answer.resultSets.map((/** @type {any} */ table) => {
    const at = (/** @type {string} */ column) => table.headers.indexOf(column);
    return {
      ...table,
      rowSet: table.rowSet.map((/** @type {any[]} */ row) => {
        if (String(row[at("PLAYER_ID")]) !== id) return row;
        const played = [...row];
        played[at("GP")] += 1;
        played[at("PTS")] += points;
        return played;
      }),
    };
  }),
});

test("once the job saves new averages, a team's leading scorers show the numbers its Roster does, without waiting for the season's next update", async () => {
  const answers = listAnswers();
  const { docs, runJob, wait, endGames } = createRun({ answers });
  await runJob();
  const findStewart = () =>
    findTeamLeaders(docs.stored.get("seasons/2026"), "NYL").find(
      (leader) => String(leader.id) === STEWART,
    );
  const before = findStewart();

  answers[nameTotalsRequest(2026)] = addGame(answers[nameTotalsRequest(2026)], STEWART, 40);
  await endGames(2);
  wait(5);
  await runJob();

  const roster = docs.stored.get("averages/2026").players;
  const shown = findTeamLeaders(docs.stored.get("seasons/2026"), "NYL");
  assert.equal(shown.length, 5);
  assert.ok(Number(findStewart()?.points) > Number(before?.points));
  for (const leader of shown) {
    const onRoster = roster.find((/** @type {any} */ player) => player.id === leader.id);
    assert.deepEqual(
      [leader.games, ...readAverages(leader)],
      [onRoster.games, ...readAverages(onRoster)],
      leader.lastName,
    );
  }
});

test("a team's roster from the store is the one the league's feeds make, with who ESPN says is out and why", async () => {
  const { docs, runJob } = createRun();
  await runJob();

  const fromStore = await askForRoster("team=IND&season=2026", { docs });
  const fromLeague = await askForRoster("team=IND&season=2026");
  assert.deepEqual(fromStore.body, fromLeague.body);
  assert.ok(fromStore.body.players.some((/** @type {any} */ player) => player.out?.reason));
  assert.deepEqual(fromStore.requests, []);
});

test("a run that finds nothing new reads nothing from the league and saves nothing but its status", async () => {
  const { docs, league, runJob, wait } = createRun();
  await runJob();
  await runJob();
  const firstRuns = league.requests.length;
  const firstWrites = docs.writes.length;

  wait(5);
  await runJob();

  assert.equal(league.requests.length, firstRuns);
  assert.deepEqual(docs.writes.slice(firstWrites), [STATUS_KEY]);
});

test("a game's end has the next run read the five stats feeds, and once more as the stats settle, and nothing else", async () => {
  const { league, runJob, wait, endGames } = createRun();
  await runJob();
  await runJob();

  await endGames(2);
  const beforeFinal = league.requests.length;
  wait(5);
  await runJob();
  const afterFinal = league.requests.slice(beforeFinal);
  wait(10);
  await runJob();
  const settled = league.requests.slice(beforeFinal + afterFinal.length);
  wait(5);
  await runJob();

  const statsHost = "https://stats.wnba.com/stats/";
  const readsStats = (/** @type {string} */ url) =>
    /^(leaguedashplayerstats|playergamelogs|leaguegamelog)\?/.test(url.slice(statsHost.length));
  assert.equal(afterFinal.length, STATS_FEEDS);
  assert.ok(afterFinal.every(readsStats));
  assert.equal(settled.length, STATS_FEEDS);
  assert.equal(league.requests.length, beforeFinal + 2 * STATS_FEEDS);
});

test("a final the feeds answer the same for saves no document but the status", async () => {
  const { docs, runJob, wait, endGames } = createRun();
  await runJob();
  await runJob();
  const writes = docs.writes.length;

  await endGames(2);
  wait(5);
  await runJob();

  assert.deepEqual(docs.writes.slice(writes), [STATUS_KEY]);
});

test("a past season the store keeps is filled once, after the current one, and never read again", async () => {
  const { docs, league, runJob, wait } = createRun();
  await runJob();
  const pastReads = league.requests.filter((url) => /Season=2025/.test(url));

  wait(5);
  await runJob();
  wait(24 * 60);
  await runJob();

  assert.equal(pastReads.length, STATS_FEEDS + TEAM_COUNT + 1);
  assert.equal(league.requests.filter((url) => /Season=2025/.test(url)).length, pastReads.length);
  const ionescu = await askForPlayer(`id=${IONESCU}&team=NYL&season=2025`, { docs });
  assert.deepEqual(ionescu.body, (await askForPlayer(`id=${IONESCU}&team=NYL&season=2025`)).body);
  assert.deepEqual(ionescu.requests, []);
});

test("a past season filled before the sheets read a column is filled once more, and then never again", async () => {
  const { storage, league, runJob, wait } = createRun();
  await storage.put("filled:2025", true);
  await runJob();
  const pastReads = league.requests.filter((url) => /Season=2025/.test(url));

  wait(24 * 60);
  await runJob();

  assert.equal(pastReads.length, STATS_FEEDS + TEAM_COUNT + 1);
  assert.equal(league.requests.filter((url) => /Season=2025/.test(url)).length, pastReads.length);
});

// Each season's totals as the player job kept them before it kept each player's team.
/** @param {number} season */
const nameOldTotalsRequest = (season) =>
  `https://stats.wnba.com/stats/leaguedashplayerstats?College=&Conference=&Country=&DateFrom=&DateTo=&Division=&DraftPick=&DraftYear=&GameScope=&GameSegment=&Height=&LastNGames=0&LeagueID=10&Location=&MeasureType=Base&Month=0&OpponentTeamID=0&Outcome=&PORound=0&PaceAdjust=N&PerMode=Totals&Period=0&PlayerExperience=&PlayerPosition=&PlusMinus=N&Rank=N&Season=${season}&SeasonSegment=&SeasonType=Regular+Season&ShotClockRange=&StarterBench=&TeamID=0&VsConference=&VsDivision=&Weight= PLAYER_ID PLAYER_NAME GP MIN PTS REB AST STL BLK TOV FGM FGA FG3M FG3A FTM FTA`;

test("each season's totals kept without each player's team are forgotten, once", async () => {
  const { storage, runJob, wait } = createRun();
  const oldKeys = await Promise.all(
    [2025, 2026].map((season) => nameFeedKey("totals", nameOldTotalsRequest(season))),
  );
  for (const key of oldKeys) await storage.put(key, { answer: { at: 0, data: [] } });
  const deletes = [];
  const deleteKey = storage.delete;
  storage.delete = (key) => {
    deletes.push(key);
    return deleteKey(key);
  };

  await runJob();
  wait(5);
  await runJob();

  for (const key of oldKeys) {
    assert.equal(await storage.get(key), undefined);
    assert.equal(deletes.filter((deleted) => deleted === key).length, 1);
  }
});

test("a past season filled before the store kept every player's averages is filled once more, and saves them", async () => {
  const filled = createRun();
  await filled.runJob();
  const filledWith = await filled.storage.get("filled:2025");
  const { docs, storage, league, runJob } = createRun();
  await storage.put("filled:2025", filledWith.replace(/ averages$/, ""));

  await runJob();

  assert.ok(docs.stored.get("averages/2025").players.length > 0);
  const pastReads = league.requests.filter((url) => /Season=2025/.test(url));
  assert.equal(pastReads.length, STATS_FEEDS + TEAM_COUNT + 1);
  assert.equal(await storage.get("filled:2025"), filledWith);
});

test("ESPN's injury report is read once a run for the whole league, and says who is out only on the teams still playing", async () => {
  /** @type {any[]} */
  const series = [
    {
      round: 1,
      top: { team: "MIN", seed: 1, wins: 2 },
      bottom: { team: "NYL", seed: 8, wins: 0 },
      winner: "MIN",
    },
    {
      round: 1,
      top: { team: "LVA", seed: 3, wins: 1 },
      bottom: { team: "IND", seed: 6, wins: 1 },
      winner: null,
    },
  ];
  const { docs, league, runJob } = createRun({ series });
  await runJob();

  assert.deepEqual([isStillPlaying(series, "NYL"), isStillPlaying(series, "IND")], [false, true]);
  assert.deepEqual(
    league.requests.filter((url) => url.includes("espn.com")),
    [nameInjuriesRequest()],
  );
  /** @param {string} team */
  const listOut = (team) =>
    docs.stored
      .get(`rosters/2026-${team}`)
      .players.filter((/** @type {any} */ player) => player.out)
      .map((/** @type {any} */ player) => player.lastName);
  assert.deepEqual(listOut("NYL"), []);
  assert.deepEqual(listOut("IND"), ["Harris"]);
});

test("an injury report ESPN doesn't answer leaves no one out and names its feed for the health", async () => {
  /** @type {any[]} */
  const series = [
    {
      round: 1,
      top: { team: "LVA", seed: 3, wins: 1 },
      bottom: { team: "IND", seed: 6, wins: 1 },
      winner: null,
    },
  ];
  const answers = listAnswers();
  delete answers[nameInjuriesRequest()];
  const { docs, feedFailures, runJob } = createRun({ series, answers });
  await runJob();

  assert.deepEqual(Object.keys(feedFailures.at(-1) ?? {}), ["out"]);
  assert.ok(
    docs.stored.get("rosters/2026-IND").players.every((/** @type {any} */ player) => !player.out),
  );
});

test("ESPN's injury report isn't read once no team plays", async () => {
  /** @type {any} */
  const finals = {
    round: 3,
    top: { team: "NYL", seed: 8, wins: 3 },
    bottom: { team: "LVA", seed: 3, wins: 1 },
    winner: "NYL",
  };
  const { league, runJob } = createRun({ series: [finals] });
  await runJob();

  assert.ok(Object.keys(TEAMS).every((team) => !isStillPlaying([finals], team)));
  assert.deepEqual(
    league.requests.filter((url) => url.includes("espn.com")),
    [],
  );
});

test("current store gaps can fetch through the adapter, and storage errors stop the read", async () => {
  const { docs, runJob } = createRun();
  await runJob();
  docs.stored.delete(nameRanksKey(2026));

  const unfilled = await askForPlayer(`id=${STEWART}&team=NYL&season=2026`, { docs });
  assert.equal(unfilled.status, 200);
  assert.ok(unfilled.requests.length > 0);

  const broken = { read: async () => Promise.reject(new Error("The store answered 500")) };
  const unreadable = await askForPlayer(`id=${STEWART}&team=NYL&season=2026`, { docs: broken });
  assert.equal(unreadable.status, 502);
  assert.equal(unreadable.requests.length, 0);
});

test("each season's list of players names everyone on its rosters, with her team and number", async () => {
  const { docs, runJob } = createRun();
  await runJob();

  const index = docs.stored.get(namePlayerIndexKey(2026));
  const rostered = Object.keys(TEAMS).flatMap((team) =>
    docs.stored
      .get(`rosters/2026-${team}`)
      .players.map((/** @type {any} */ player) => `${team}:${player.id}`),
  );
  assert.deepEqual(
    index.players.map((/** @type {any} */ player) => `${player.team}:${player.id}`).sort(),
    rostered.sort(),
  );
  assert.deepEqual(
    index.players.find((/** @type {any} */ player) => player.id === STEWART),
    {
      id: STEWART,
      team: "NYL",
      number: "30",
      firstName: "Breanna",
      lastName: "Stewart",
      out: null,
    },
  );
});

/**
 * The documents the player job keeps that name players or games, by key.
 * @param {Map<string, any>} stored
 */
const listNamingDocs = (stored) =>
  [...stored].filter(([key]) =>
    /^(players\/\d{4}-|averages\/|rosters\/|player-index\/|overtimes\/|seasons\/)/.test(key),
  );

/**
 * A document of the player job's, with each player and game it names by the league's id named by
 * the store's.
 * @param {[string, any]} entry
 * @param {{ player: (id: string) => string, game: (id: string) => string }} rename
 * @returns {[string, any]}
 */
function renameNamingDoc([key, doc], rename) {
  const renamePlayers = (/** @type {any[]} */ players) =>
    players.map((player) => ({ ...player, id: rename.player(String(player.id)) }));
  const renameGames = (/** @type {Record<string, any>} */ games) =>
    Object.fromEntries(Object.entries(games).map(([id, value]) => [rename.game(id), value]));
  const numbers = key.match(/^players\/(\d{4})-(.+)$/);
  if (numbers)
    return [
      `players/${numbers[1]}-${rename.player(numbers[2])}`,
      {
        ...doc,
        lastGame: doc.lastGame && { ...doc.lastGame, gameId: rename.game(doc.lastGame.gameId) },
        playoffPoints: renameGames(doc.playoffPoints),
      },
    ];
  if (key.startsWith("overtimes/")) return [key, { ...doc, games: renameGames(doc.games) }];
  if (key.startsWith("seasons/"))
    return [key, doc.leaders ? { ...doc, leaders: renamePlayers(doc.leaders) } : doc];
  return [key, { ...doc, players: renamePlayers(doc.players) }];
}

test("a store naming its records by minted ids keeps the same players and games, each by the id the ledger holds for it", async () => {
  const byLeague = createRun();
  await byLeague.runJob();
  const { ctx } = createDurableObjectContext();
  const identityLookup = createIdentityLookup(ctx.storage, "wnba", {
    readNativeVendor: async () => "wnba",
  });
  const byMinted = createRun({ identityLookup });
  await byMinted.runJob();

  /** @type {Record<"player" | "game", Map<string, string>>} */
  const ledger = { player: new Map(), game: new Map() };
  const readMinted = (/** @type {"player" | "game"} */ type) => (/** @type {string} */ id) => {
    const minted = ledger[type].get(id);
    assert.ok(minted && isMintedId(type, minted), `the ledger names ${type} ${id}`);
    return minted;
  };
  const leagueDocs = listNamingDocs(byLeague.docs.stored);
  /** @type {Record<"player" | "game", Set<string>>} */
  const leagueIds = { player: new Set(), game: new Set() };
  const collect = (/** @type {"player" | "game"} */ type) => (/** @type {string} */ id) => {
    leagueIds[type].add(id);
    return id;
  };
  for (const entry of leagueDocs)
    renameNamingDoc(entry, { player: collect("player"), game: collect("game") });
  for (const type of /** @type {const} */ (["player", "game"]))
    for (const id of leagueIds[type])
      ledger[type].set(id, await identityLookup.read(type, "wnba", id));

  assert.ok(leagueIds.player.has(STEWART));
  assert.ok(leagueIds.game.size > 0);
  const renamed = leagueDocs.map((entry) =>
    renameNamingDoc(entry, { player: readMinted("player"), game: readMinted("game") }),
  );
  assert.deepEqual(
    Object.fromEntries(listNamingDocs(byMinted.docs.stored)),
    Object.fromEntries(renamed),
  );
  const numbers = [...byMinted.docs.stored].filter(([key]) => key.startsWith("players/2"));
  assert.ok(numbers.length > 0);
  for (const [key, doc] of numbers) assert.ok(!("PLAYER_ID" in (doc.totals ?? {})), key);
});

test("a season's list of players waits for every roster, and a past season gets its own as it's filled", async () => {
  const answers = listAnswers();
  delete answers[nameLeagueRosterRequest("NYL", 2026)];
  const { docs, runJob } = createRun({ answers });
  await runJob();

  assert.equal(docs.stored.get(namePlayerIndexKey(2026)), undefined);
  const past = docs.stored.get(namePlayerIndexKey(2025));
  assert.ok(past.players.some((/** @type {any} */ player) => player.id === IONESCU));
});

test("a past season filled before the store kept its list of players gets one from its saved rosters, reading nothing from the league", async () => {
  const { docs, storage, league, runJob } = createRun();
  await runJob();
  const index = docs.stored.get(namePlayerIndexKey(2025));
  docs.stored.delete(namePlayerIndexKey(2025));
  // What the release before the list of players wrote once every past season was filled.
  await storage.put("allFilled", `2026 ${await storage.get("filled:2025")}`);
  const pastReads = league.requests.filter((url) => /Season=2025/.test(url)).length;

  await createPlayerJob().updateHistory({
    docs,
    storage,
    createLoadSnapshot: () => async () => null,
    env: {},
    recordIds: LEAGUE_RECORD_IDS,
    fetchImpl: league.fetchImpl,
    now: () => NOW + 5 * MINUTE_MS,
  });

  assert.deepEqual(docs.stored.get(namePlayerIndexKey(2025)), index);
  assert.equal(league.requests.filter((url) => /Season=2025/.test(url)).length, pastReads);
});

test("stats the league hasn't answered leave the rosters saved, and the sheets reading the league until it does", async () => {
  const answers = listAnswers();
  delete answers[nameTotalsRequest(2026)];
  const { docs, runJob } = createRun({ answers });
  await runJob();

  assert.equal(docs.stored.get(nameRanksKey(2026)), undefined);
  const roster = await askForRoster("team=NYL&season=2026", { docs });
  assert.deepEqual(roster.requests, []);
  const player = await askForPlayer(`id=${STEWART}&team=NYL&season=2026`, { docs, answers });
  assert.equal(player.status, 502);
  assert.ok(player.requests.length > 0);
});

test("a feed that stops answering leaves what the store saved from it", async () => {
  const answers = listAnswers();
  const { docs, runJob, wait, endGames } = createRun({ answers });
  await runJob();
  const ranks = docs.stored.get(nameRanksKey(2026));
  const writes = docs.writes.length;

  delete answers[nameTotalsRequest(2026)];
  await endGames(2);
  wait(5);
  await runJob();

  assert.deepEqual(docs.writes.slice(writes), [STATUS_KEY]);
  assert.deepEqual(docs.stored.get(nameRanksKey(2026)), ranks);
});

test("one job keeps each store it serves whole, however many there are", async () => {
  const job = createPlayerJob();
  const first = createRun({ job });
  const second = createRun({ job });

  await first.runJob();
  await second.runJob();

  assert.ok(second.docs.stored.get(nameRanksKey(2026)));
  assert.deepEqual([...second.docs.stored.keys()].sort(), [...first.docs.stored.keys()].sort());
});

test("each run saves its status: the requests it made by feed, what it saved, and the past season it filled", async () => {
  const { docs, league, runJob, wait, endGames } = createRun();
  await runJob();

  const first = docs.stored.get(STATUS_KEY);
  assert.equal(first.ranAt, new Date(NOW).toISOString());
  assert.equal(
    first.requests + docs.stored.get("players-history/status").requests,
    league.requests.length,
  );
  assert.deepEqual(first.feeds, {
    totals: 1,
    playerGames: 2,
    teamGames: 2,
    roster: TEAM_COUNT,
    playerList: 1,
    out: 1,
  });
  assert.deepEqual(Object.keys(first.saved).sort(), [
    "averages",
    "overtimes",
    "player-index",
    "players",
    "ranks",
    "rosters",
    "seasons",
  ]);
  assert.equal(first.saved.ranks, 1);
  assert.equal(first.saved.seasons, 1);
  assert.equal(first.saved["player-index"], 1);
  assert.equal(Object.hasOwn(first, "pastSeason"), false);
  assert.deepEqual(docs.stored.get("players-history/status").pastSeason, {
    season: 2025,
    isWhole: true,
  });
  assert.equal(first.lastFailure, null);
  assert.equal(first.leagueReads, 0);

  await endGames(2);
  wait(5);
  const beforeFinal = league.requests.length;
  await runJob();

  const afterFinal = docs.stored.get(STATUS_KEY);
  assert.equal(afterFinal.requests, league.requests.length - beforeFinal);
  assert.equal(afterFinal.requests, STATS_FEEDS);
  assert.deepEqual(afterFinal.feeds, { totals: 1, playerGames: 2, teamGames: 2 });
  assert.deepEqual(afterFinal.saved, {});
  assert.equal(Object.hasOwn(afterFinal, "pastSeason"), false);
});

test("the status keeps a run's failure, with when it ran, until another run fails", async () => {
  const answers = listAnswers();
  const totals = answers[nameTotalsRequest(2026)];
  delete answers[nameTotalsRequest(2026)];
  const { docs, runJob, wait, endGames } = createRun({ answers });
  await runJob();

  const failed = docs.stored.get(STATUS_KEY).lastFailure;
  assert.equal(failed.at, new Date(NOW).toISOString());
  assert.match(failed.message, /^Reading 2026's regular-season totals failed: /);

  answers[nameTotalsRequest(2026)] = withSeasonColumns(2026, totals);
  await endGames(2);
  wait(5);
  await runJob();

  assert.ok(docs.stored.get(nameRanksKey(2026)));
  assert.deepEqual(docs.stored.get(STATUS_KEY).lastFailure, failed);
});

test("the status says how many sheets the store's count saw read from the league", async () => {
  const { docs, storage, runJob } = createRun();
  await storage.put("count:leagueReads", 3);

  await runJob();

  assert.equal(docs.stored.get(STATUS_KEY).leagueReads, 3);
});

test("a sheet read from the league is counted only when the store could have had it", async () => {
  const { docs, runJob } = createRun();
  await runJob();
  let counted = 0;
  const countLeagueRead = async () => {
    counted += 1;
  };
  const askWithCount = (/** @type {string} */ query) =>
    createPlayerServer({
      recordIds: LEAGUE_RECORD_IDS,
      loadRoster: createRosterServer({
        recordIds: LEAGUE_RECORD_IDS,
        fetchImpl: createLeagueFetch(listAnswers()).fetchImpl,
      }).loadRoster,
      fetchImpl: createLeagueFetch(listAnswers()).fetchImpl,
      now: () => NOW,
    }).servePlayer(
      new URL(`https://wnba.test/player?${query}`),
      readFromStore(docs),
      countLeagueRead,
    );

  assert.equal((await askWithCount(`id=${STEWART}&team=NYL&season=2026`)).status, 200);
  assert.equal(counted, 0);

  docs.stored.delete(nameRanksKey(2026));
  assert.equal((await askWithCount(`id=${STEWART}&team=NYL&season=2026`)).status, 200);
  assert.equal(counted, 1);

  docs.stored.delete(nameRanksKey(2025));
  await askWithCount(`id=${STEWART}&team=NYL&season=2025`);
  assert.equal(counted, 1, "a season before the current one isn't counted, as MLB's aren't");
});

test("a count the store can't take still answers the sheet", async (t) => {
  t.mock.method(console, "error", () => {});
  const { docs } = createRun();
  const response = await createPlayerServer({
    recordIds: LEAGUE_RECORD_IDS,
    loadRoster: createRosterServer({
      recordIds: LEAGUE_RECORD_IDS,
      fetchImpl: createLeagueFetch(listAnswers()).fetchImpl,
    }).loadRoster,
    fetchImpl: createLeagueFetch(listAnswers()).fetchImpl,
    now: () => NOW,
  }).servePlayer(
    new URL(`https://wnba.test/player?id=${STEWART}&team=NYL&season=2026`),
    readFromStore(docs),
    () => Promise.reject(new Error("The store answered 500")),
  );

  assert.equal(response.status, 200);
});

test("once every past season is filled, a run lists the seasons again only when the current one changes", async () => {
  const { docs, runJob, wait } = createRun();
  await runJob();
  wait(5);
  await runJob();
  const listings = docs.lists.length;

  wait(5);
  await runJob();
  wait(24 * 60);
  await runJob();
  assert.equal(docs.lists.length, listings);

  docs.stored.set("live/current", { season: 2027 });
  docs.stored.set("seasons/2027", { year: 2027, games: [], series: [] });
  wait(5);
  await runJob();

  assert.deepEqual(docs.lists.slice(listings), ["seasons"]);
  assert.equal(docs.stored.get("players-history/status").pastSeason.season, 2026);
});

test("past seasons filled with other columns are listed again", async () => {
  const { docs, storage, runJob } = createRun();
  await storage.put("allFilled", "2026 PLAYER_ID PTS");

  await runJob();

  assert.deepEqual(docs.lists, ["seasons"]);
});

test("actual live player writes and historical refills reject malformed feeds and recover across restarts", async () => {
  for (const historical of [false, true]) {
    const season = historical ? 2025 : 2026;
    const answers = listAnswers();
    const context = createDurableObjectContext();
    const store = new SeasonStore(context.ctx, {});
    const docs = { ...store.docs, stored: context.stored };
    const seeds = {
      "live/current": { season: 2026 },
      "seasons/2026": { year: 2026, games: [], series: [] },
      "seasons/2025": { year: 2025, games: [], series: [] },
    };
    for (const [key, value] of Object.entries(seeds)) await docs.write(key, value);
    const publications = [];
    store.announceChange = (key) => {
      if (keys.includes(key)) publications.push(key);
    };
    const storage = createJobStorage();
    const league = createLeagueFetch(answers);
    const totals = answers[nameTotalsRequest(season)].resultSets[0];
    const roster = answers[nameLeagueRosterRequest("NYL", season)].resultSets[0];
    const pointsColumn = totals.headers.indexOf("PTS");
    const idColumn = roster.headers.indexOf("PLAYER_ID");
    const originalPoints = totals.rowSet[0][pointsColumn];
    const originalId = roster.rowSet[0][idColumn];
    let time = NOW;
    const statusKey = historical ? "players-history/status" : STATUS_KEY;
    const keys = [
      nameRanksKey(season),
      nameNumbersKey(season, String(totals.rowSet[0][totals.headers.indexOf("PLAYER_ID")])),
      nameRosterKey(season, "NYL"),
      nameNumbersKey(season, historical ? IONESCU : STEWART),
    ];
    const update = async () => {
      if (historical) {
        storage.stored.clear();
        await storage.delete(`filled:${season}`);
        await storage.delete("allFilled");
      }
      const before = league.requests.length;
      const context = {
        docs,
        storage,
        env: {},
        recordIds: LEAGUE_RECORD_IDS,
        fetchImpl: league.fetchImpl,
        now: () => time,
        createLoadSnapshot: () => async () => null,
      };
      const job = createPlayerJob();
      await (historical ? job.updateHistory(context) : job.updateStore(context));
      assert.equal(docs.stored.get(statusKey).requests, league.requests.length - before);
      const rosterReads = TEAM_COUNT + (historical ? 0 : ESPN_ROSTER_READS_PER_RUN);
      assert.ok(league.requests.length - before <= STATS_FEEDS + rosterReads + 2);
      time += Math.max(...Object.values(FEEDS).map((feed) => feed.maxAgeMs)) + 1;
    };
    totals.rowSet[0][pointsColumn] = -1;
    roster.rowSet[0][idColumn] = "invalid";
    await update();
    for (const key of keys) assert.equal(docs.stored.has(key), false, key);
    assert.match(docs.stored.get(statusKey).lastFailure.message, /Invalid sports data/);
    assert.equal(await storage.get(`filled:${season}`), undefined);
    totals.rowSet[0][pointsColumn] = originalPoints;
    roster.rowSet[0][idColumn] = originalId;
    await update();
    const valid = keys.map((key) => structuredClone(docs.stored.get(key)));
    assert.ok(valid.every(Boolean));
    const playerId = keys[1].split("-").at(-1);
    const identity = await store.identities.lookup.readEntry("player", playerId);
    assert.equal(identity.facts.season, season);
    assert.ok(valid[3].lastGame);
    assert.equal(valid[3].lastGame.season, season);
    const gameId = valid[3].lastGame.gameId;
    const gameIdentity = await store.identities.lookup.readEntry("game", gameId);
    assert.equal(gameIdentity.facts.season, season);
    publications.length = 0;
    await update();
    assert.deepEqual(publications, []);
    const cacheKey = await nameFeedKey(
      "totals",
      `${nameTotalsRequest(season)} ${TOTALS_FEED_COLUMNS.join(" ")}`,
    );
    const cached = structuredClone(storage.stored.get(cacheKey).answer.data);
    totals.rowSet[0][pointsColumn] = -1;
    roster.rowSet[0][idColumn] = "invalid";
    await update();
    assert.deepEqual(
      keys.map((key) => docs.stored.get(key)),
      valid,
    );
    assert.deepEqual(await store.identities.lookup.readEntry("player", playerId), identity);
    assert.deepEqual(await store.identities.lookup.readEntry("game", gameId), gameIdentity);
    assert.deepEqual(publications, []);
    if (!historical) assert.deepEqual(storage.stored.get(cacheKey).answer.data, cached);
    totals.rowSet[0][pointsColumn] = originalPoints + 1;
    roster.rowSet[0][idColumn] = originalId;
    await update();
    assert.notDeepEqual(docs.stored.get(keys[1]), valid[1]);
    assert.deepEqual(docs.stored.get(keys[2]), valid[2]);
  }
});

test("historical malformed roster facts and opponent scores recover with the same retained storage", async () => {
  for (const corrupted of ["debut", "birthday", "opponent", "name"]) {
    const answers = listAnswers();
    const docs = createDocs({
      "live/current": { season: 2026 },
      "seasons/2025": { year: 2025, games: [], series: [] },
    });
    const storage = createJobStorage();
    const league = createLeagueFetch(answers);
    let time = NOW;
    const roster = answers[nameLeagueRosterRequest("NYL", 2025)].resultSets[0];
    const id = roster.rowSet[0][roster.headers.indexOf("PLAYER_ID")];
    const listed = answers[namePlayerListRequest(2025)].resultSets[0];
    const person = listed.rowSet.find((row) => row[listed.headers.indexOf("PERSON_ID")] === id);
    const teamGames = answers[nameTeamGameLogRequest(2025, PLAYOFFS)].resultSets[0];
    const totals = answers[nameTotalsRequest(2025)].resultSets[0];
    const row =
      corrupted === "debut"
        ? person
        : corrupted === "birthday"
          ? roster.rowSet[0]
          : corrupted === "name"
            ? totals.rowSet[0]
            : teamGames.rowSet[0];
    const headers =
      corrupted === "debut"
        ? listed.headers
        : corrupted === "birthday"
          ? roster.headers
          : corrupted === "name"
            ? totals.headers
            : teamGames.headers;
    const column = headers.indexOf(
      corrupted === "debut"
        ? "FROM_YEAR"
        : corrupted === "birthday"
          ? "BIRTH_DATE"
          : corrupted === "name"
            ? "PLAYER_NAME"
            : "PLUS_MINUS",
    );
    const original = row[column];
    row[column] =
      corrupted === "debut"
        ? "2016.5"
        : corrupted === "birthday"
          ? "JAN 01, 2099"
          : corrupted === "name"
            ? " "
            : row[headers.indexOf("PTS")] + 1;
    const update = async () => {
      await createPlayerJob().updateHistory({
        docs,
        storage,
        env: {},
        recordIds: LEAGUE_RECORD_IDS,
        fetchImpl: league.fetchImpl,
        now: () => time,
        createLoadSnapshot: () => async () => null,
      });
    };
    await update();
    assert.equal(await storage.get("filled:2025"), undefined, corrupted);
    assert.match(
      docs.stored.get("players-history/status").lastFailure.message,
      /Invalid sports data/,
    );
    row[column] = original;
    time =
      Math.max(time, (await storage.get("past-retry:2025")) ?? time) +
      FEEDS.playerList.maxAgeMs +
      1;
    await update();
    assert.ok(await storage.get("filled:2025"), corrupted);
    assert.ok(docs.stored.get(nameRosterKey(2025, "NYL")), corrupted);
    assert.ok(docs.stored.get(nameRanksKey(2025)), corrupted);
    assert.ok(league.requests.length <= 2 * (STATS_FEEDS + TEAM_COUNT + 1));
  }
});

test("a malformed player list preserves a complete kept roster when its raw cache is absent", async () => {
  const { describeRoster } = await import("../worker/src/adapters/roster.js");
  const answers = listAnswers();
  const kept = describeRoster({
    ids: LEAGUE_STORE_IDS,
    onPlayerFailure: (error) => {
      throw error;
    },
    team: "NYL",
    season: 2025,
    leagueRoster: answers[nameLeagueRosterRequest("NYL", 2025)],
    playerList: answers[namePlayerListRequest(2025)],
    outPlayers: [],
    now: NOW,
  });
  answers[namePlayerListRequest(2025)] = structuredClone(answers[namePlayerListRequest(2025)]);
  const table = answers[namePlayerListRequest(2025)].resultSets[0];
  const column = table.headers.indexOf("FROM_YEAR");
  const rosterTable = answers[nameLeagueRosterRequest("NYL", 2025)].resultSets[0];
  const id = rosterTable.rowSet[0][rosterTable.headers.indexOf("PLAYER_ID")];
  const listed = table.rowSet.find((row) => row[table.headers.indexOf("PERSON_ID")] === id);
  const original = listed[column];
  listed[column] = "2016.5";
  const run = createRun({ answers });
  const key = nameRosterKey(2025, "NYL");
  run.docs.stored.set(key, kept);
  await run.runJob();
  assert.deepEqual(run.docs.stored.get(key), kept);
  assert.equal(await run.storage.get("filled:2025"), undefined);
  run.wait(((await run.storage.get("past-retry:2025")) - NOW) / MINUTE_MS + 1);
  await run.runJob();
  assert.deepEqual(run.docs.stored.get(key), kept);
  assert.equal(await run.storage.get("filled:2025"), undefined);
  listed[column] = original;
  run.wait(FEEDS.playerList.maxAgeMs / MINUTE_MS + 1);
  await run.runJob();
  assert.deepEqual(run.docs.stored.get(key), kept);
  assert.ok(await run.storage.get("filled:2025"));
});

test("malformed player-list identities preserve roster facts and recover in the same job", async () => {
  for (const value of ["bad", "1627668", -1]) {
    const answers = structuredClone(listAnswers());
    const run = createRun({ answers });
    await run.runJob();
    const key = nameRosterKey(2026, "NYL");
    const kept = structuredClone(run.docs.stored.get(key));
    const table = answers[namePlayerListRequest(2026)].resultSets[0];
    const column = table.headers.indexOf("PERSON_ID");
    const row = table.rowSet.find((row) => row[column] === Number(STEWART));
    const original = row[column];
    row[column] = value;
    run.wait(24 * 60 + 1);
    await run.runJob();
    assert.deepEqual(run.docs.stored.get(key), kept, String(value));
    assert.match(run.docs.stored.get(STATUS_KEY).lastFailure.message, /Invalid sports data/);
    row[column] = original;
    row[table.headers.indexOf("COLLEGE")] = "Recovery College";
    run.wait(6);
    await run.runJob();
    assert.equal(
      run.docs.stored.get(key).players.find((player) => player.id === STEWART).college,
      "Recovery College",
    );
    assert.equal(
      run.league.requests.filter((url) => url === namePlayerListRequest(2026)).length,
      3,
    );
  }
});

test("a failed player-list transport preserves a canonical roster without a raw cached answer", async () => {
  const { describeRoster } = await import("../worker/src/adapters/roster.js");
  const answers = structuredClone(listAnswers());
  const path = namePlayerListRequest(2025);
  const original = answers[path];
  const key = nameRosterKey(2025, "NYL");
  const kept = describeRoster({
    ids: LEAGUE_STORE_IDS,
    onPlayerFailure: (error) => {
      throw error;
    },
    team: "NYL",
    season: 2025,
    leagueRoster: answers[nameLeagueRosterRequest("NYL", 2025)],
    playerList: original,
    outPlayers: [],
    now: NOW,
  });
  answers[path] = {};
  const run = createRun({ answers });
  run.docs.stored.set(key, kept);
  await run.runJob();
  assert.deepEqual(run.docs.stored.get(key), kept);
  assert.equal(await run.storage.get("filled:2025"), undefined);
  answers[path] = original;
  run.wait(((await run.storage.get("past-retry:2025")) - NOW) / MINUTE_MS + 1);
  await run.runJob();
  assert.deepEqual(run.docs.stored.get(key), kept);
  assert.ok(await run.storage.get("filled:2025"));
});

test("a malformed newest WNBA season backs off across restarts while older history fills", async () => {
  const answers = structuredClone(listAnswers());
  for (const [url, answer] of Object.entries(answers)) {
    if (url.includes("Season=2025"))
      answers[url.replace("Season=2025", "Season=2024")] = structuredClone(answer);
  }
  const totals = answers[nameTotalsRequest(2025)].resultSets[0];
  const column = totals.headers.indexOf("PTS");
  const original = totals.rowSet[0][column];
  totals.rowSet[0][column] = -1;
  const run = createRun({ answers });
  run.docs.stored.set("seasons/2024", { year: 2024, games: [], series: [] });
  const update = (time) =>
    createPlayerJob().updateHistory({
      docs: run.docs,
      storage: run.storage,
      env: {},
      recordIds: LEAGUE_RECORD_IDS,
      now: () => time,
      fetchImpl: run.league.fetchImpl,
      createLoadSnapshot: () => async () => null,
    });
  await update(NOW);
  assert.equal(await run.storage.get("filled:2025"), undefined);
  const attempts = () =>
    run.league.requests.filter((url) => url === nameTotalsRequest(2025)).length;
  assert.equal(attempts(), 1);
  await update(NOW + 6 * MINUTE_MS);
  assert.equal(attempts(), 1);
  assert.ok(await run.storage.get("filled:2024"));
  await update(NOW + 12 * MINUTE_MS);
  assert.equal(attempts(), 1);
  assert.equal(await run.storage.get("allFilled"), undefined);
  totals.rowSet[0][column] = original;
  await update((await run.storage.get("past-retry:2025")) + 1);
  assert.ok(await run.storage.get("filled:2025"));
  assert.equal(await run.storage.get("past-retry:2025"), undefined);
});

test("a rostered player with persistently bad list facts does not refetch the all-time list early", async () => {
  const answers = structuredClone(listAnswers());
  const run = createRun({ answers });
  await run.runJob();
  const key = nameRosterKey(2026, "NYL");
  const kept = structuredClone(run.docs.stored.get(key));
  const path = namePlayerListRequest(2026);
  const table = answers[path].resultSets[0];
  const row = table.rowSet.find(
    (row) => row[table.headers.indexOf("PERSON_ID")] === Number(STEWART),
  );
  const column = table.headers.indexOf("FROM_YEAR");
  const original = row[column];
  const requests = (url) => run.league.requests.filter((request) => request === url).length;
  row[column] = "2016.5";
  run.wait(24 * 60 + 1);
  await run.runJob();
  const lists = requests(path);
  const rosters = requests(nameLeagueRosterRequest("NYL", 2026));
  for (let minute = 0; minute < 4; minute += 1) {
    run.wait(1);
    await run.runJob();
  }
  assert.equal(requests(path), lists);
  assert.equal(requests(nameLeagueRosterRequest("NYL", 2026)), rosters);
  run.wait(1);
  await run.runJob();
  assert.equal(requests(path), lists);
  assert.equal(requests(nameLeagueRosterRequest("NYL", 2026)), rosters);
  assert.deepEqual(run.docs.stored.get(key), kept);
  row[column] = original;
  row[table.headers.indexOf("COLLEGE")] = "Recovered College";
  run.wait(FEEDS.playerList.maxAgeMs / MINUTE_MS + 1);
  await run.runJob();
  assert.equal(requests(path), lists + 1);
  assert.equal(requests(nameLeagueRosterRequest("NYL", 2026)), rosters + 1);
  assert.equal(
    run.docs.stored.get(key).players.find((player) => player.id === STEWART).college,
    "Recovered College",
  );
});

test("raw shifted stat rows cannot become valid through trimming in the actual writer", async () => {
  const answers = structuredClone(listAnswers());
  const path = nameTotalsRequest(2026);
  const table = answers[path].resultSets[0];
  const column = table.headers.indexOf("PTS");
  const original = [...table.rowSet[0]];
  table.rowSet[0].splice(column, 1);
  const run = createRun({ answers });
  await run.runJob();
  assert.equal(run.docs.stored.has(nameRanksKey(2026)), false);
  assert.match(run.docs.stored.get(STATUS_KEY).lastFailure.message, /Invalid sports table/);
  table.rowSet[0] = [...original];
  run.wait(6);
  await run.runJob();
  const id = String(original[table.headers.indexOf("PLAYER_ID")]);
  const key = nameNumbersKey(2026, id);
  const kept = structuredClone(run.docs.stored.get(key));
  assert.equal(kept.totals.PTS, original[column]);
  table.rowSet[0].splice(column, 1);
  run.wait(6 * 60 + 1);
  await run.runJob();
  assert.deepEqual(run.docs.stored.get(key), kept);
  table.rowSet[0] = [...original];
  table.rowSet[0][column] += 1;
  run.wait(6);
  await run.runJob();
  assert.equal(run.docs.stored.get(key).totals.PTS, original[column] + 1);
});

test("cold roster and player-list requests stay concurrent", async () => {
  const run = createRun();
  const pending = createDeferred();
  const started = createDeferred();
  const listStarted = createDeferred();
  const fetchImpl = async (url) => {
    if (url === namePlayerListRequest(2026)) listStarted.resolve();
    if (url === nameLeagueRosterRequest("NYL", 2026)) {
      started.resolve();
      await pending.promise;
    }
    return run.league.fetchImpl(url);
  };
  const update = createPlayerJob().updateStore({
    docs: run.docs,
    storage: run.storage,
    env: {},
    recordIds: LEAGUE_RECORD_IDS,
    fetchImpl,
    now: () => NOW,
    createLoadSnapshot: () => async () => null,
  });
  await started.promise;
  const deadline = new AbortController();
  try {
    await Promise.race([
      listStarted.promise,
      delay(2000, null, { signal: deadline.signal }).then(() =>
        assert.fail("player list waits for a roster"),
      ),
    ]);
  } finally {
    deadline.abort();
    pending.resolve();
  }
  await update;
  assert.ok(run.docs.stored.get(nameRosterKey(2026, "NYL")));
});

test("stale roster and player-list refreshes retain upstream concurrency", async () => {
  const job = createPlayerJob();
  const run = createRun({ job });
  await run.runJob();
  run.wait(25 * 60);
  const pending = createDeferred();
  const started = createDeferred();
  const listStarted = createDeferred();
  const fetchImpl = async (url) => {
    if (url === namePlayerListRequest(2026)) listStarted.resolve();
    if (url === nameLeagueRosterRequest("NYL", 2026)) {
      started.resolve();
      await pending.promise;
    }
    return run.league.fetchImpl(url);
  };
  const update = job.updateStore({
    docs: run.docs,
    storage: run.storage,
    env: {},
    recordIds: LEAGUE_RECORD_IDS,
    fetchImpl,
    now: () => NOW + 25 * 60 * MINUTE_MS,
    createLoadSnapshot: () => async () => null,
  });
  await started.promise;
  const deadline = new AbortController();
  try {
    await Promise.race([
      listStarted.promise,
      delay(2000, null, { signal: deadline.signal }).then(() =>
        assert.fail("player list waits for a roster"),
      ),
    ]);
  } finally {
    deadline.abort();
    pending.resolve();
    await update;
  }
  assert.ok(run.docs.stored.get(nameRosterKey(2026, "NYL")));
});

test("cold bad player-list facts affect only that player while teammates, other rosters and search keep their facts", async () => {
  for (const damage of ["debut", "name", "unused"]) {
    const answers = structuredClone(listAnswers());
    const table = answers[namePlayerListRequest(2026)].resultSets[0];
    const row = table.rowSet.find(
      (row) => row[table.headers.indexOf("PERSON_ID")] === Number(STEWART),
    );
    if (damage === "debut") row[table.headers.indexOf("FROM_YEAR")] = "2016.5";
    if (damage === "name") {
      row[table.headers.indexOf("PLAYER_FIRST_NAME")] = "";
      row[table.headers.indexOf("PLAYER_LAST_NAME")] = "";
    }
    if (damage === "unused") {
      const unused = [...row];
      unused[table.headers.indexOf("PERSON_ID")] = 999999999;
      unused[table.headers.indexOf("PLAYER_FIRST_NAME")] = null;
      unused[table.headers.indexOf("FROM_YEAR")] = "bad";
      table.rowSet.push(unused);
    }
    const run = createRun({ answers });
    await run.runJob();
    const roster = run.docs.stored.get(nameRosterKey(2026, "NYL"));
    const listed = table.rowSet.find(
      (row) => row[table.headers.indexOf("PERSON_ID")] === Number(IONESCU),
    );
    const teammate = roster.players.find((player) => player.id === IONESCU);
    assert.equal(teammate.college, listed[table.headers.indexOf("COLLEGE")]);
    assert.ok(teammate.debut);
    assert.ok(
      run.docs.stored.get(nameRosterKey(2026, "LVA")).players.some((player) => player.debut),
    );
    const index = run.docs.stored.get(namePlayerIndexKey(2026));
    assert.ok(index.players.some((player) => player.id === IONESCU));
    assert.equal(
      roster.players.find((player) => player.id === STEWART).debut === null,
      damage !== "unused",
    );
    if (damage !== "unused")
      assert.match(
        run.docs.stored.get(STATUS_KEY).lastFailure.message,
        /roster player \d+ failed: Invalid sports data/,
      );
    else assert.equal(run.docs.stored.get(STATUS_KEY).lastFailure, null);
  }
});

test("a joined roster failure preserves the kept roster, retries only after its wait and recovers", async () => {
  const answers = structuredClone(listAnswers());
  const run = createRun({ answers });
  await run.runJob();
  const key = nameRosterKey(2026, "NYL");
  const kept = structuredClone(run.docs.stored.get(key));
  const path = nameLeagueRosterRequest("NYL", 2026);
  const table = answers[path].resultSets[0];
  const row = table.rowSet[0];
  const original = [...row];
  row[table.headers.indexOf("PLAYER_ID")] = 999999999;
  row[table.headers.indexOf("PLAYER")] = "";
  let time = NOW + FEEDS.playerList.maxAgeMs + MINUTE_MS;
  const update = () =>
    createPlayerJob().updateStore({
      docs: run.docs,
      storage: run.storage,
      env: {},
      recordIds: LEAGUE_RECORD_IDS,
      now: () => time,
      fetchImpl: run.league.fetchImpl,
      createLoadSnapshot: () => async () => null,
    });
  const requests = () => run.league.requests.filter((url) => url === path).length;
  await update();
  const reads = requests();
  assert.deepEqual(run.docs.stored.get(key), kept);
  assert.match(
    run.docs.stored.get(STATUS_KEY).lastFailure.message,
    /Keeping NYL's 2026 roster failed: Invalid sports data/,
  );
  const retryAt = time + FAILED_FEED_WAIT_MS;
  for (let checkAt = time + MINUTE_MS; checkAt < retryAt; checkAt += MINUTE_MS) {
    time = checkAt;
    await update();
    assert.equal(requests(), reads);
    assert.deepEqual(run.docs.stored.get(key), kept);
  }
  row.splice(0, row.length, ...original);
  row[table.headers.indexOf("NUM")] = "99";
  time = retryAt;
  await update();
  assert.equal(requests(), reads + 1);
  assert.equal(run.docs.stored.get(key).players[0].number, "99");
});

test("budget-limited history resumes the newest season each run before reading older history", async () => {
  const { createRequestBudget, HISTORY_REQUESTS_PER_RUN } =
    await import("../../../shared/worker/request-budget.js");
  const answers = structuredClone(listAnswers());
  for (const [url, answer] of Object.entries(answers))
    if (url.includes("Season=2025"))
      answers[url.replace("Season=2025", "Season=2024")] = structuredClone(answer);
  const run = createRun({ answers });
  run.docs.stored.set("seasons/2024", { year: 2024, games: [], series: [] });
  for (let attempt = 0; attempt < 10 && !(await run.storage.get("filled:2025")); attempt += 1) {
    const budget = createRequestBudget(run.league.fetchImpl, HISTORY_REQUESTS_PER_RUN);
    const before = run.league.requests.length;
    await createPlayerJob().updateHistory({
      docs: run.docs,
      storage: run.storage,
      env: {},
      recordIds: LEAGUE_RECORD_IDS,
      now: () => NOW + attempt * 5 * MINUTE_MS,
      fetchImpl: budget.fetchImpl,
      remainingRequests: budget.remaining,
      createLoadSnapshot: () => async () => null,
    });
    assert.ok(run.league.requests.length - before <= HISTORY_REQUESTS_PER_RUN);
    assert.ok(run.league.requests.every((url) => !url.includes("Season=2024")));
    assert.equal(await run.storage.get("past-retry:2025"), undefined);
    assert.equal(run.docs.stored.get("players-history/status").pastSeason.season, 2025);
    assert.equal(
      run.docs.stored.get("players-history/status").pastSeason.isWhole,
      !!(await run.storage.get("filled:2025")),
    );
  }
  assert.ok(await run.storage.get("filled:2025"));
  const budget = createRequestBudget(run.league.fetchImpl, HISTORY_REQUESTS_PER_RUN);
  await createPlayerJob().updateHistory({
    docs: run.docs,
    storage: run.storage,
    env: {},
    recordIds: LEAGUE_RECORD_IDS,
    now: () => NOW + 60 * MINUTE_MS,
    fetchImpl: budget.fetchImpl,
    remainingRequests: budget.remaining,
    createLoadSnapshot: () => async () => null,
  });
  assert.ok(run.league.requests.some((url) => url.includes("Season=2024")));
});

test("a historical malformed roster name rejects its cached feed despite a matching kept player and recovers", async () => {
  const { describeRoster } = await import("../worker/src/adapters/roster.js");
  const answers = structuredClone(listAnswers());
  const path = nameLeagueRosterRequest("NYL", 2025);
  const roster = answers[path].resultSets[0];
  const row = roster.rowSet[0];
  const id = row[roster.headers.indexOf("PLAYER_ID")];
  const listed = answers[namePlayerListRequest(2025)].resultSets[0];
  const key = nameRosterKey(2025, "NYL");
  const kept = describeRoster({
    ids: LEAGUE_STORE_IDS,
    onPlayerFailure: (error) => {
      throw error;
    },
    team: "NYL",
    season: 2025,
    leagueRoster: answers[path],
    playerList: answers[namePlayerListRequest(2025)],
    outPlayers: [],
    now: NOW,
  });
  listed.rowSet = listed.rowSet.filter(
    (person) => person[listed.headers.indexOf("PERSON_ID")] !== id,
  );
  const original = row[roster.headers.indexOf("PLAYER")];
  row[roster.headers.indexOf("PLAYER")] = "";
  const run = createRun({ answers });
  run.docs.stored.set(key, kept);
  let time = NOW;
  const update = () =>
    createPlayerJob().updateHistory({
      docs: run.docs,
      storage: run.storage,
      env: {},
      recordIds: LEAGUE_RECORD_IDS,
      now: () => time,
      fetchImpl: run.league.fetchImpl,
      createLoadSnapshot: () => async () => null,
    });
  await update();
  assert.deepEqual(run.docs.stored.get(key), kept);
  assert.equal(await run.storage.get("filled:2025"), undefined);
  assert.match(
    run.docs.stored.get("players-history/status").lastFailure.message,
    /Keeping NYL's 2025 roster failed/,
  );
  row[roster.headers.indexOf("PLAYER")] = original;
  row[roster.headers.indexOf("NUM")] = "99";
  time = (await run.storage.get("past-retry:2025")) + 1;
  await update();
  assert.ok(await run.storage.get("filled:2025"));
  assert.equal(run.docs.stored.get(key).players[0].number, "99");
  assert.equal(run.league.requests.filter((url) => url === path).length, 2);
});

test("bad list facts retain only list fields while current roster fields and injury status change", async () => {
  const answers = structuredClone(listAnswers());
  const series = [
    {
      round: 1,
      top: { team: "LVA", seed: 3, wins: 1 },
      bottom: { team: "IND", seed: 6, wins: 1 },
      winner: null,
    },
  ];
  const run = createRun({ answers, series });
  await run.runJob();
  const key = nameRosterKey(2026, "IND");
  const kept = structuredClone(
    run.docs.stored.get(key).players.find((player) => player.lastName === "Harris"),
  );
  assert.ok(kept.out);
  const table = answers[nameLeagueRosterRequest("IND", 2026)].resultSets[0];
  const row = table.rowSet.find(
    (row) => String(row[table.headers.indexOf("PLAYER_ID")]) === kept.id,
  );
  const listed = answers[namePlayerListRequest(2026)].resultSets[0];
  const entry = listed.rowSet.find(
    (row) => String(row[listed.headers.indexOf("PERSON_ID")]) === kept.id,
  );
  entry[listed.headers.indexOf("FROM_YEAR")] = "2016.5";
  row[table.headers.indexOf("NUM")] = "99";
  row[table.headers.indexOf("PLAYER")] = "Roster Alias";
  row[table.headers.indexOf("POSITION")] = "F";
  row[table.headers.indexOf("BIRTH_DATE")] = "JAN 01, 1990";
  run.wait(FEEDS.playerList.maxAgeMs / MINUTE_MS + 1);
  await run.runJob();
  const stillOut = run.docs.stored.get(key).players.find((player) => player.id === kept.id);
  assert.equal(stillOut.number, "99");
  assert.ok(stillOut.out);
  answers[nameInjuriesRequest()] = { injuries: [] };
  run.wait(FEEDS.out.maxAgeMs / MINUTE_MS + 1);
  await run.runJob();
  const current = run.docs.stored.get(key).players.find((player) => player.id === kept.id);
  assert.equal(current.number, "99");
  assert.equal(current.position, "F");
  assert.notEqual(current.age, kept.age);
  assert.equal(current.out, null);
  for (const field of ["college", "country", "debut", "firstName", "lastName"])
    assert.equal(current[field], kept[field]);
  assert.match(
    run.docs.stored.get(STATUS_KEY).lastFailure.message,
    new RegExp(`roster player ${kept.id} failed`),
  );
});

test("the live roster reader isolates a bad list fact and identifies the player in its report", async (context) => {
  const answers = structuredClone(listAnswers());
  const listed = answers[namePlayerListRequest(2026)].resultSets[0];
  const row = listed.rowSet.find(
    (row) => row[listed.headers.indexOf("PERSON_ID")] === Number(STEWART),
  );
  row[listed.headers.indexOf("FROM_YEAR")] = "2016.5";
  const logged = [];
  context.mock.method(console, "error", (message) => logged.push(message));
  const roster = await createRosterReader({
    recordIds: LEAGUE_RECORD_IDS,
    fetchImpl: createLeagueFetch(answers).fetchImpl,
    now: () => NOW,
  })("NYL:2026");
  assert.equal(roster.players.find((player) => player.id === STEWART).debut, null);
  assert.ok(roster.players.find((player) => player.id === IONESCU).debut);
  assert.ok(
    logged.some((message) =>
      message.includes(`roster player ${STEWART} failed: Invalid sports data`),
    ),
  );
});

test("a malformed historical feed that spends the last request backs off so older history can fill", async () => {
  const { createRequestBudget, HISTORY_REQUESTS_PER_RUN } =
    await import("../../../shared/worker/request-budget.js");
  const answers = structuredClone(listAnswers());
  for (const [url, answer] of Object.entries(answers))
    if (url.includes("Season=2025"))
      answers[url.replace("Season=2025", "Season=2024")] = structuredClone(answer);
  const run = createRun({ answers });
  run.docs.stored.set("seasons/2024", { year: 2024, games: [], series: [] });
  const readFeed = async (url) => {
    const response = await run.league.fetchImpl(url);
    if (!url.includes("Season=2025")) return response;
    const answer = await response.json();
    const table = answer.resultSets[0];
    table.headers.push(table.headers[0]);
    return Response.json(answer);
  };
  const update = (time, limit) => {
    const budget = createRequestBudget(readFeed, limit);
    return createPlayerJob().updateHistory({
      docs: run.docs,
      storage: run.storage,
      env: {},
      recordIds: LEAGUE_RECORD_IDS,
      now: () => time,
      fetchImpl: budget.fetchImpl,
      remainingRequests: budget.remaining,
      createLoadSnapshot: () => async () => null,
    });
  };
  await update(NOW, 1);
  assert.equal(run.league.requests.length, 1);
  assert.ok((await run.storage.get("past-retry:2025")) > NOW);
  assert.match(
    run.docs.stored.get("players-history/status").lastFailure.message,
    /Invalid sports table/,
  );
  const before = run.league.requests.length;
  await update(NOW + 5 * MINUTE_MS, HISTORY_REQUESTS_PER_RUN);
  assert.ok(run.league.requests.length > before);
  assert.ok(run.league.requests.slice(before).every((url) => url.includes("Season=2024")));
});

const NYL_LEAGUE_ROSTER = nameLeagueRosterRequest("NYL", 2026);
const NYL_ESPN_ROSTER = nameEspnRosterRequest("NYL", 2026);

/** @param {string} url */
const isEspnRosterRead = (url) => /\/teams\/\d+\/roster\?/.test(url);

/** @param {any} leagueRoster */
function readLeagueRows(leagueRoster) {
  const table = leagueRoster.resultSets.find(
    (/** @type {any} */ set) => set.name === "CommonTeamRoster",
  );
  return table.rowSet.map((/** @type {any[]} */ row) =>
    Object.fromEntries(table.headers.map((header, index) => [header, row[index]])),
  );
}

/** @param {any} leagueRoster */
function readLeagueCoach(leagueRoster) {
  const table = leagueRoster.resultSets.find((/** @type {any} */ set) => set.name === "Coaches");
  const row = table.rowSet.find((/** @type {any[]} */ row) => row.includes("Head Coach"));
  return row[table.headers.indexOf("COACH_NAME")];
}

test("while the league refuses a team's roster for the season being played, ESPN's stands in under the league's ids, and the league's takes it back once it answers", async () => {
  const answers = listAnswers();
  const leagueRoster = answers[NYL_LEAGUE_ROSTER];
  delete answers[NYL_LEAGUE_ROSTER];
  answers[NYL_ESPN_ROSTER] = ESPN_ROSTERS.rosters["NYL:2026"];
  const run = createRun({ answers });
  const espnPlayers = ESPN_ROSTERS.rosters["NYL:2026"].athletes;
  const leagueIds = new Set(readLeagueRows(leagueRoster).map((row) => String(row.PLAYER_ID)));

  await run.runJob();
  const standIn = run.docs.stored.get(nameRosterKey(2026, "NYL"));
  assert.equal(standIn.coach, "James Wade");
  assert.deepEqual(
    standIn.players.map((/** @type {any} */ player) => player.number),
    espnPlayers.map((/** @type {any} */ athlete) => athlete.jersey),
  );
  assert.ok(standIn.players.every((/** @type {any} */ player) => leagueIds.has(player.id)));
  assert.deepEqual(run.league.requests.filter(isEspnRosterRead), [NYL_ESPN_ROSTER]);
  assert.deepEqual(Object.keys(run.feedFailures.at(-1) ?? {}), ["roster"]);

  answers[NYL_LEAGUE_ROSTER] = leagueRoster;
  run.wait(FAILED_FEED_WAIT_MS / MINUTE_MS);
  await run.runJob();
  const taken = run.docs.stored.get(nameRosterKey(2026, "NYL"));
  assert.equal(taken.coach, readLeagueCoach(leagueRoster));
  assert.deepEqual(
    taken.players.map((/** @type {any} */ player) => player.id),
    readLeagueRows(leagueRoster).map((row) => String(row.PLAYER_ID)),
  );
  assert.deepEqual(run.league.requests.filter(isEspnRosterRead), [NYL_ESPN_ROSTER]);
  assert.deepEqual(run.feedFailures.at(-1), {});
});

/**
 * The league's list of every player with one more player under a name one of its players has.
 * @param {any} playerList
 * @param {{ firstName: string, lastName: string }} name
 */
function addNamesake(playerList, { firstName, lastName }) {
  const withNamesake = structuredClone(playerList);
  const table = withNamesake.resultSets.find(
    (/** @type {any} */ set) => set.name === "PlayerIndex",
  );
  const column = (/** @type {string} */ header) => table.headers.indexOf(header);
  const namesake = [
    ...table.rowSet.find(
      (/** @type {any[]} */ row) =>
        row[column("PLAYER_FIRST_NAME")] === firstName &&
        row[column("PLAYER_LAST_NAME")] === lastName,
    ),
  ];
  namesake[column("PERSON_ID")] = 999999999;
  table.rowSet.push(namesake);
  return withNamesake;
}

/**
 * The league's id for the player its roster lists under a name.
 * @param {any} leagueRoster
 * @param {string} displayName
 */
const findRosterId = (leagueRoster, displayName) =>
  String(readLeagueRows(leagueRoster).find((row) => row.PLAYER === displayName).PLAYER_ID);

test("in a store keeping minted ids, ESPN's roster stands in under the ids the saved roster and ESPN's associations hold, telling namesakes apart", async () => {
  const espnRoster = ESPN_ROSTERS.rosters["NYL:2026"];
  const [guarded, named] = espnRoster.athletes;
  const answers = listAnswers();
  answers[namePlayerListRequest(2026)] = addNamesake(answers[namePlayerListRequest(2026)], named);
  const guardedLeagueId = findRosterId(answers[NYL_LEAGUE_ROSTER], guarded.displayName);
  const { ctx } = createDurableObjectContext();
  const ledger = createIdentityLookup(ctx.storage, "wnba", {
    readNativeVendor: async () => "wnba",
  });
  const identityLookup = {
    ...ledger,
    readEligible: async (
      /** @type {string} */ type,
      /** @type {string} */ vendor,
      /** @type {string} */ espnId,
    ) =>
      type === "player" && vendor === ESPN_VENDOR && espnId === guarded.id
        ? { internalId: await ledger.read("player", "wnba", guardedLeagueId) }
        : null,
  };
  const run = createRun({ answers, identityLookup });
  await run.runJob();
  const keptIds = run.docs.stored
    .get(nameRosterKey(2026, "NYL"))
    .players.map((/** @type {any} */ player) => player.id);
  delete answers[NYL_LEAGUE_ROSTER];
  const renamed = structuredClone(espnRoster);
  Object.assign(renamed.athletes[0], {
    firstName: "Someone",
    lastName: "Unlisted",
    displayName: "Someone Unlisted",
  });
  answers[NYL_ESPN_ROSTER] = renamed;

  run.wait(FEEDS.roster.maxAgeMs / MINUTE_MS + 1);
  await run.runJob();

  const standIn = run.docs.stored.get(nameRosterKey(2026, "NYL"));
  assert.equal(standIn.coach, "James Wade");
  assert.deepEqual(
    standIn.players.map((/** @type {any} */ player) => player.number),
    espnRoster.athletes.map((/** @type {any} */ athlete) => athlete.jersey),
  );
  assert.ok(
    standIn.players.every(
      (/** @type {any} */ player) => isMintedId("player", player.id) && keptIds.includes(player.id),
    ),
  );
});

test("ESPN's rosters are read only for the season being played, and only for a team whose roster the league refuses", async () => {
  const answers = listAnswers();
  for (const [key, answer] of Object.entries(ESPN_ROSTERS.rosters)) {
    const [team, season] = key.split(":");
    answers[nameEspnRosterRequest(team, Number(season))] = answer;
    answers[nameEspnRosterRequest(team, Number(season) - 1)] = answer;
  }
  delete answers[nameLeagueRosterRequest("NYL", 2025)];
  const run = createRun({ answers });

  await run.runJob();

  assert.ok(run.league.requests.includes(nameLeagueRosterRequest("NYL", 2025)));
  assert.deepEqual(run.league.requests.filter(isEspnRosterRead), []);
});

for (const [espn, failure] of /** @type {const} */ ([
  [
    "lists a player the league doesn't",
    /Matching NYL's 2026 ESPN roster failed: A player has no league id/,
  ],
  ["doesn't answer", /Reading 2026's NYL ESPN roster failed/],
  ["can't be matched", /Matching NYL's 2026 ESPN roster failed: A malformed association/],
])) {
  test(`while the league refuses a team's roster and ESPN's ${espn}, the roster stays as the league last gave it, saying why`, async () => {
    const answers = listAnswers();
    const identityLookup = {
      nameStoreIds: async (
        /** @type {string} */ _type,
        /** @type {{ vendorId: string }[]} */ records,
      ) => new Map(records.map(({ vendorId }) => [vendorId, vendorId])),
      readVendorId: async (
        /** @type {string} */ _type,
        /** @type {string} */ _vendor,
        /** @type {string} */ id,
      ) => id,
      readEligible: async () => {
        if (espn.startsWith("can't")) throw new Error("A malformed association");
        return null;
      },
    };
    const run = createRun({ answers, identityLookup });
    await run.runJob();
    const kept = run.docs.stored.get(nameRosterKey(2026, "NYL"));
    delete answers[NYL_LEAGUE_ROSTER];
    if (!espn.startsWith("doesn't")) answers[NYL_ESPN_ROSTER] = ESPN_ROSTERS.rosters["NYL:2026"];
    if (espn.startsWith("lists")) {
      const roster = structuredClone(ESPN_ROSTERS.rosters["NYL:2026"]);
      roster.athletes.push({
        ...roster.athletes[0],
        id: "999999999",
        firstName: "Someone",
        lastName: "Unlisted",
        displayName: "Someone Unlisted",
      });
      answers[NYL_ESPN_ROSTER] = roster;
    }

    run.wait(FEEDS.roster.maxAgeMs / MINUTE_MS + 1);
    await run.runJob();

    assert.deepEqual(run.docs.stored.get(nameRosterKey(2026, "NYL")), kept);
    assert.deepEqual(run.league.requests.filter(isEspnRosterRead), [NYL_ESPN_ROSTER]);
    assert.match(run.docs.stored.get(STATUS_KEY).lastFailure.message, failure);
  });
}

test("an ESPN roster the store can't keep is turned away as ESPN's answer, not the league's, and read again once its retry is due", async () => {
  const answers = listAnswers();
  delete answers[NYL_LEAGUE_ROSTER];
  const roster = structuredClone(ESPN_ROSTERS.rosters["NYL:2026"]);
  const birthday = roster.athletes[0].dateOfBirth;
  roster.athletes[0].dateOfBirth = "2030-01-01T08:00Z";
  answers[NYL_ESPN_ROSTER] = roster;
  const run = createRun({ answers });
  const espnReads = () => run.league.requests.filter(isEspnRosterRead).length;

  await run.runJob();
  assert.equal(run.docs.stored.get(nameRosterKey(2026, "NYL")), undefined);
  assert.match(
    run.docs.stored.get(STATUS_KEY).lastFailure.message,
    /Keeping NYL's 2026 roster failed/,
  );
  const record = run.storage.stored.get(await nameFeedKey("espnRoster", NYL_ESPN_ROSTER));
  assert.equal(typeof record.reason, "string");

  run.wait(1);
  await run.runJob();
  assert.equal(espnReads(), 1);

  roster.athletes[0].dateOfBirth = birthday;
  run.wait(FAILED_FEED_WAIT_MS / MINUTE_MS);
  await run.runJob();
  assert.equal(espnReads(), 2);
  assert.equal(run.docs.stored.get(nameRosterKey(2026, "NYL")).coach, "James Wade");
});

test("an ESPN roster that lists no one stands in for no one, and is kept as ESPN's answer, not a failing feed, until it's old", async () => {
  const answers = listAnswers();
  const connecticutLeagueRoster = nameLeagueRosterRequest("CON", 2026);
  const connecticutEspnRoster = nameEspnRosterRequest("CON", 2026);
  const leagueRoster = answers[connecticutLeagueRoster];
  delete answers[connecticutLeagueRoster];
  answers[connecticutEspnRoster] = ESPN_ROSTERS.rosters["CON:2026"];
  const run = createRun({ answers });
  const espnReads = () => run.league.requests.filter(isEspnRosterRead).length;
  assert.equal(ESPN_ROSTERS.rosters["CON:2026"].athletes.length, 0);

  await run.runJob();
  assert.equal(espnReads(), 1);
  assert.equal(run.docs.stored.get(nameRosterKey(2026, "CON")), undefined);
  assert.deepEqual(Object.keys(run.feedFailures.at(-1) ?? {}), ["roster"]);

  run.wait(FAILED_FEED_WAIT_MS / MINUTE_MS);
  await run.runJob();
  assert.equal(espnReads(), 1);
  assert.deepEqual(Object.keys(run.feedFailures.at(-1) ?? {}), ["roster"]);

  answers[connecticutLeagueRoster] = leagueRoster;
  run.wait(FAILED_FEED_WAIT_MS / MINUTE_MS);
  await run.runJob();
  assert.deepEqual(
    run.docs.stored
      .get(nameRosterKey(2026, "CON"))
      .players.map((/** @type {any} */ player) => player.id),
    readLeagueRows(leagueRoster).map((row) => String(row.PLAYER_ID)),
  );
});

test("while the league refuses every roster, a run reads a few of ESPN's, and later runs read the rest", async () => {
  const answers = listAnswers();
  for (const team of Object.keys(TEAMS)) {
    delete answers[nameLeagueRosterRequest(team, 2026)];
    answers[nameEspnRosterRequest(team, 2026)] = ESPN_ROSTERS.rosters[`${team}:2026`];
  }
  const run = createRun({ answers });
  const espnReads = () => new Set(run.league.requests.filter(isEspnRosterRead));

  const reads = [];
  for (let runs = 0; espnReads().size < TEAM_COUNT && runs < TEAM_COUNT; runs += 1) {
    const before = run.league.requests.length;
    await run.runJob();
    reads.push(run.league.requests.slice(before).filter(isEspnRosterRead).length);
    assert.deepEqual(Object.keys(run.feedFailures.at(-1) ?? {}), ["roster"]);
    run.wait(FAILED_FEED_WAIT_MS / MINUTE_MS);
  }

  assert.equal(espnReads().size, TEAM_COUNT);
  assert.ok(reads.every((count) => count <= ESPN_ROSTER_READS_PER_RUN));
  assert.equal(reads.length, Math.ceil(TEAM_COUNT / ESPN_ROSTER_READS_PER_RUN));
  assert.equal(run.docs.stored.get(nameRosterKey(2026, "NYL")).coach, "James Wade");
});

test("the status counts only the ESPN rosters a run read, not those its budget held back", async () => {
  const answers = listAnswers();
  for (const team of Object.keys(TEAMS)) {
    delete answers[nameLeagueRosterRequest(team, 2026)];
    answers[nameEspnRosterRequest(team, 2026)] = ESPN_ROSTERS.rosters[`${team}:2026`];
  }
  const run = createRun({ answers });

  await run.runJob();

  assert.equal(run.league.requests.filter(isEspnRosterRead).length, ESPN_ROSTER_READS_PER_RUN);
  assert.equal(run.docs.stored.get(STATUS_KEY).feeds.espnRoster, ESPN_ROSTER_READS_PER_RUN);
});

test("teams whose ESPN roster keeps failing wait behind the rest for a run's few ESPN reads", async () => {
  const answers = listAnswers();
  const failing = Object.keys(TEAMS).slice(0, ESPN_ROSTER_READS_PER_RUN);
  for (const team of Object.keys(TEAMS)) {
    delete answers[nameLeagueRosterRequest(team, 2026)];
    if (!failing.includes(team))
      answers[nameEspnRosterRequest(team, 2026)] = ESPN_ROSTERS.rosters[`${team}:2026`];
  }
  const run = createRun({ answers });

  for (let runs = 0; runs < Math.ceil(TEAM_COUNT / ESPN_ROSTER_READS_PER_RUN); runs += 1) {
    await run.runJob();
    run.wait(FAILED_FEED_WAIT_MS / MINUTE_MS);
  }

  const unread = Object.keys(TEAMS).filter(
    (team) => !run.league.requests.includes(nameEspnRosterRequest(team, 2026)),
  );
  assert.deepEqual(unread, []);
});
