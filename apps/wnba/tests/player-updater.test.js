import {
  createIdentityLookup,
  createRecordIds,
  LEAGUE_RECORD_IDS,
} from "../../../shared/worker/identity.js";
import test from "node:test";
import assert from "node:assert/strict";
import { isStillPlaying } from "../page/js/series.js";
import { findTeamCodeByEspnId, listTeamCodes } from "../page/js/teams.js";
import { createPlayerServer } from "../worker/src/player.js";
import { nameRanksKey, nameNumbersKey } from "../worker/src/adapters/player.js";
import { namePlayerIndexKey } from "#shared/page-search.js";
import { createPlayerJob } from "../worker/src/player-updater.js";
import {
  ESPN_TOTALS,
  KEPT_ROSTERS,
  describeStoredFinal,
  listPlayerAnswers,
} from "./player-fixtures.js";
import { nameInjuriesRequest } from "../worker/src/injuries.js";
import { createRosterServer } from "../worker/src/roster.js";
import { nameRosterKey } from "../worker/src/adapters/roster.js";
import { nameEspnRosterRequest, nameEspnStatsRequest } from "../worker/src/adapters/espn-roster.js";
import { nameGameDetailsKey } from "../worker/src/store-docs.js";
import { nameReadsKey } from "../../../shared/worker/game-details-job.js";
import { createDocs, createJobStorage } from "../../../tests/job-context.js";
import { findTeamLeaders } from "../page/js/team-view.js";
import { createDurableObjectContext } from "../../../tests/durable-object-context.js";
import { isMintedId } from "../../../shared/page/store-path.js";
import { ESPN_VENDOR } from "../../../shared/worker/espn-adapter.js";
import { readPlayerName } from "../../../shared/worker/player-name.js";
import {
  createRequestBudget,
  HISTORY_REQUESTS_PER_RUN,
} from "../../../shared/worker/request-budget.js";

const NOW = Date.parse(ESPN_TOTALS.recordedAt);
const MINUTE_MS = 60 * 1000;
// ESPN's ids for Breanna Stewart and Sabrina Ionescu.
const STEWART = "2998928";
const IONESCU = "4066533";
const STATUS_KEY = "players/status";
const HISTORY_STATUS_KEY = "players-history/status";
// The rosters of the season being played, before any change of the off-season: the Sun's, which
// ESPN lists no one on in December, as the store kept it from the league.
const KEPT_SUN = KEPT_ROSTERS.rosters[2026].CON;

/** @param {Record<string, number>} counts */
const sumCounts = (counts) => Object.values(counts).reduce((sum, count) => sum + count, 0);

/**
 * ESPN's roster answer for the Sun as it read before the off-season, from the roster the store kept
 * then, each player under ESPN's id for her where its statistics name her.
 */
function describeSunAnswer() {
  const espnIds = new Map(
    ESPN_TOTALS.totals[2026].athletes.map((/** @type {any} */ entry) => [
      readPlayerName(entry.athlete),
      entry.athlete.id,
    ]),
  );
  return {
    season: { year: 2026 },
    coach: [{ firstName: "Rachid", lastName: "Meziane" }],
    athletes: KEPT_SUN.players.map((/** @type {any} */ player, /** @type {number} */ index) => ({
      id: espnIds.get(readPlayerName(player)) ?? String(9900000 + index),
      firstName: player.firstName,
      lastName: player.lastName,
      displayName: `${player.firstName} ${player.lastName}`,
      jersey: player.number,
      position: { abbreviation: player.position },
      height: 72,
      experience: { years: 2 },
    })),
  };
}

/** ESPN's answers with every team's roster listing its players. */
function listFullAnswers() {
  const answers = listPlayerAnswers();
  answers[nameEspnRosterRequest("CON", 2026)] = describeSunAnswer();
  return answers;
}

/** @param {Record<string, any>} answers */
function createEspnFetch(answers) {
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

/**
 * @param {string} name
 * @param {number} points
 */
const describeLine = (name, points) => {
  const [firstName, ...rest] = name.split(" ");
  return { firstName, lastName: rest.join(" "), points, minutes: 30 };
};

// Three of the Liberty's finals: one in regulation, one in overtime, and one in the playoffs.
const FINALS = [
  describeStoredFinal({
    id: "1022600101",
    start: "2026-07-01T23:30:00Z",
    away: {
      team: "NYL",
      score: 90,
      players: [
        { id: STEWART, ...describeLine("Breanna Stewart", 25) },
        { id: null, ...describeLine("Unnamed Player", 4) },
      ],
    },
    home: { team: "IND", score: 85 },
  }),
  describeStoredFinal({
    id: "1022600102",
    start: "2026-07-05T19:00:00Z",
    period: 5,
    away: {
      team: "NYL",
      score: 101,
      players: [{ id: STEWART, ...describeLine("Breanna Stewart", 31) }],
    },
    home: { team: "LVA", score: 99 },
  }),
  describeStoredFinal({
    id: "1022600201",
    start: "2026-09-14T23:00:00Z",
    round: 1,
    away: {
      team: "NYL",
      score: 78,
      players: [{ id: STEWART, ...describeLine("Breanna Stewart", 22) }],
    },
    home: { team: "MIN", score: 80 },
  }),
];

/**
 * The store's documents for a season's finals: the schedule listing each, and each one's details.
 * @param {number} season
 * @param {typeof FINALS} finals
 */
const describeFinalDocs = (season, finals) => ({
  [`schedules/${season}`]: { year: season, games: finals.map((final) => final.game) },
  ...Object.fromEntries(
    finals.map((final) => [nameGameDetailsKey(final.game.id), { boxScore: final.boxScore }]),
  ),
});

/**
 * A store whose current season is 2026, with 2025 kept from before, and the job that keeps its
 * players, run as the store runs it.
 * @param {{ series?: any[], answers?: Record<string, any>, job?: ReturnType<typeof createPlayerJob>, identityLookup?: any, docs?: Record<string, any> }} [options]
 */
function createRun({
  series = [],
  answers = listFullAnswers(),
  job = createPlayerJob(),
  identityLookup = null,
  docs: initial = {},
} = {}) {
  const docs = createDocs({
    "live/current": { season: 2026 },
    "seasons/2026": { year: 2026, games: [], series },
    "seasons/2025": { year: 2025, games: [], series: [] },
    [nameRosterKey(2025, "NYL")]: KEPT_ROSTERS.rosters[2025].NYL,
    [nameRosterKey(2026, "CON")]: KEPT_SUN,
    ...describeFinalDocs(2026, FINALS),
    ...initial,
  });
  const storage = createJobStorage();
  const espn = createEspnFetch(answers);
  const clock = { now: NOW };
  /** @type {Record<string, string>[]} */
  const feedFailures = [];
  const recordIds = identityLookup
    ? createRecordIds(identityLookup, ESPN_VENDOR, ["wnba"])
    : LEAGUE_RECORD_IDS;
  const createContext = () => ({
    docs,
    storage,
    createLoadSnapshot: () => async () => null,
    env: {},
    recordIds,
    fetchImpl: espn.fetchImpl,
    now: () => clock.now,
    identityLookup,
  });
  const runJob = async () => {
    await job.updateStore({
      ...createContext(),
      saveFeedFailures: async (/** @type {Record<string, string>} */ failures) => {
        feedFailures.push(failures);
      },
    });
    await job.updateHistory(createContext());
  };
  /** @param {number} minutes */
  const wait = (minutes) => {
    clock.now += minutes * MINUTE_MS;
  };
  /** @param {number} count more finals the schedule lists than before, with no box score yet */
  const endGames = async (count) => {
    const schedule = docs.stored.get("schedules/2026");
    const ended = Array.from({ length: count }, (_, index) => ({
      id: `10226009${String(schedule.games.length + index).padStart(2, "0")}`,
      start: "2026-08-01T23:00:00Z",
      round: null,
      state: "final",
      away: { team: "SEA", score: 80 },
      home: { team: "MIN", score: 82 },
    }));
    docs.stored.set("schedules/2026", { ...schedule, games: [...schedule.games, ...ended] });
  };
  return { docs, storage, espn, feedFailures, runJob, createContext, wait, endGames };
}

/** @param {any} docs */
const readFromStore = (docs) => (/** @type {string} */ key) => docs.read(key);

/**
 * A player's sheet as the Worker answers it from the store.
 * @param {string} query
 * @param {any} docs
 */
async function askForPlayer(query, docs) {
  const response = await createPlayerServer().servePlayer(
    new URL(`https://wnba.test/player?${query}`),
    readFromStore(docs),
  );
  return { status: response.status, body: await response.json() };
}

/**
 * A team's roster as the Worker answers it from the store.
 * @param {string} query
 * @param {any} docs
 */
async function askForRoster(query, docs) {
  const response = await createRosterServer().serveRoster(
    new URL(`https://wnba.test/roster?${query}`),
    readFromStore(docs),
  );
  return { status: response.status, body: await response.json() };
}

/** @param {any} numbers */
const readAverages = (numbers) => [numbers.points, numbers.rebounds, numbers.assists];

test("a player's sheet shows her season from ESPN's totals and her games from the box scores the store keeps", async () => {
  const { docs, runJob } = createRun();
  await runJob();

  const { status, body } = await askForPlayer(`id=${STEWART}&team=NYL&season=2026`, docs);
  assert.equal(status, 200);
  assert.deepEqual(
    [body.firstName, body.lastName, body.facts.number],
    ["Breanna", "Stewart", "30"],
  );
  assert.equal(body.regularSeason.games, 42);
  assert.equal(body.regularSeason.averages.points.toFixed(1), "20.8");
  assert.deepEqual(body.playoffPoints, { 1022600201: 22 });
  assert.deepEqual(
    {
      gameId: body.lastGame.gameId,
      day: body.lastGame.day,
      isPlayoffs: body.lastGame.isPlayoffs,
      isWin: body.lastGame.isWin,
      points: body.lastGame.points,
    },
    { gameId: "1022600201", day: "2026-09-14", isPlayoffs: true, isWin: false, points: 22 },
  );
});

test("a player's last game reads as the game sheet's box score does, from the same stored document", async () => {
  const { docs, runJob } = createRun();
  await runJob();

  const boxScore = docs.stored.get(nameGameDetailsKey("1022600201")).boxScore;
  const line = boxScore.away.players.find((/** @type {any} */ player) => player.id === STEWART);
  const { lastGame } = docs.stored.get(nameNumbersKey(2026, STEWART));
  assert.deepEqual(
    [lastGame.points, lastGame.minutes, lastGame.teamScore, lastGame.opponentScore],
    [line.points, line.minutes, boxScore.away.score, boxScore.home.score],
  );
});

test("a player a final's box score leaves out, as it does one who sat out, or names without the store's id, has no game from it", async () => {
  const { docs, runJob } = createRun();
  await runJob();

  const ionescu = docs.stored.get(nameNumbersKey(2026, IONESCU));
  assert.equal(ionescu.lastGame, null);
  assert.ok([...docs.stored.keys()].every((key) => !key.includes("null")));
});

test("a player's Roster averages, her team's leading scorers, and her sheet show the same numbers, from one read of the season's totals", async () => {
  const { docs, runJob } = createRun();
  await runJob();

  const averages = docs.stored.get("averages/2026").players;
  const liberty = findTeamLeaders(docs.stored.get("seasons/2026"), "NYL");
  assert.equal(liberty.length, 5);
  assert.ok(liberty.some((leader) => String(leader.id) === STEWART));
  for (const leader of liberty) {
    const sheet = (await askForPlayer(`id=${leader.id}&team=NYL&season=2026`, docs)).body;
    const onRoster = averages.find((/** @type {any} */ player) => player.id === leader.id);
    const { games, averages: onSheet } = sheet.regularSeason;
    assert.deepEqual(readAverages(onRoster), readAverages(onSheet), leader.lastName);
    assert.deepEqual(readAverages(leader), readAverages(onSheet), leader.lastName);
    assert.deepEqual([onRoster.games, leader.games], [games, games], leader.lastName);
  }
});

/**
 * ESPN's totals with one more game for a player, in which she scored `points`.
 * @param {any} answer
 * @param {string} id
 * @param {number} points
 */
function addGame(answer, id, points) {
  const names = new Map(
    answer.categories.map((/** @type {any} */ category) => [category.name, category.names]),
  );
  /** @param {any} category */
  const addToCategory = (category) => {
    const values = [...category.values];
    if (category.name === "general") values[names.get("general").indexOf("gamesPlayed")] += 1;
    if (category.name === "offensive") values[names.get("offensive").indexOf("points")] += points;
    return { ...category, values };
  };
  return {
    ...answer,
    athletes: answer.athletes.map((/** @type {any} */ entry) =>
      entry.athlete.id === id
        ? { ...entry, categories: entry.categories.map(addToCategory) }
        : entry,
    ),
  };
}

test("once the job saves new averages, a team's leading scorers show the numbers its Roster does, without waiting for the season's next update", async () => {
  const answers = listFullAnswers();
  const { docs, runJob, wait, endGames } = createRun({ answers });
  await runJob();
  const findStewart = () =>
    findTeamLeaders(docs.stored.get("seasons/2026"), "NYL").find(
      (leader) => String(leader.id) === STEWART,
    );
  const before = findStewart();

  const request = nameEspnStatsRequest(2026, 1);
  answers[request] = addGame(answers[request], STEWART, 40);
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

test("a team's roster is ESPN's, with its players' facts and who ESPN says is out and why", async () => {
  const { docs, runJob } = createRun();
  await runJob();

  const { status, body } = await askForRoster("team=NYL&season=2026", docs);
  assert.equal(status, 200);
  assert.equal(body.coach, "James Wade");
  const stewart = body.players.find((/** @type {any} */ player) => player.id === STEWART);
  assert.deepEqual(
    [stewart.number, stewart.position, stewart.height, stewart.college, stewart.country],
    ["30", "F", "6'4\"", "UConn", "USA"],
  );
  assert.equal(body.players.length, 15);
});

test("a player's first season is the earliest any season the store keeps her on gives, not ESPN's count of her seasons, which skips one she sat out", async () => {
  /** @param {number} season @param {number} debut */
  const keepStewart = (season, debut) => ({
    [`seasons/${season}`]: { year: season, games: [], series: [] },
    [nameRosterKey(season, "NYL")]: {
      ...KEPT_ROSTERS.rosters[2025].NYL,
      season,
      players: [{ ...KEPT_ROSTERS.rosters[2025].NYL.players[0], id: STEWART, debut }],
    },
  });
  const { docs, runJob } = createRun({
    docs: { ...keepStewart(2025, 2017), ...keepStewart(2024, 2016), ...keepStewart(2023, 2018) },
  });
  await runJob();

  const { body } = await askForRoster("team=NYL&season=2026", docs);
  const stewart = body.players.find((/** @type {any} */ player) => player.id === STEWART);
  assert.equal(stewart.debut, 2016);
});

test("a run that finds nothing new reads nothing from ESPN and saves nothing but its status", async () => {
  const { docs, espn, runJob, wait } = createRun();
  await runJob();
  await runJob();
  const firstRuns = espn.requests.length;
  const firstWrites = docs.writes.length;

  wait(5);
  await runJob();

  assert.equal(espn.requests.length, firstRuns);
  assert.deepEqual(docs.writes.slice(firstWrites), [STATUS_KEY]);
});

test("a game's end has the next run read the season's totals, once more as they settle, and nothing else", async () => {
  const { espn, runJob, wait, endGames } = createRun();
  await runJob();
  await runJob();

  await endGames(2);
  const beforeFinal = espn.requests.length;
  wait(5);
  await runJob();
  const afterFinal = espn.requests.slice(beforeFinal);
  wait(10);
  await runJob();
  const settled = espn.requests.slice(beforeFinal + afterFinal.length);
  wait(5);
  await runJob();

  assert.deepEqual(afterFinal, [nameEspnStatsRequest(2026, 1)]);
  assert.deepEqual(settled, [nameEspnStatsRequest(2026, 1)]);
  assert.equal(espn.requests.length, beforeFinal + 2);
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

test("a final's box score saved after its end gives its players their game, reading ESPN for nothing but the season's totals", async () => {
  const [regular, overtime, playoff] = FINALS;
  const { docs, espn, runJob, wait } = createRun({
    docs: describeFinalDocs(2026, [regular, overtime]),
  });
  await runJob();
  assert.equal(docs.stored.get(nameNumbersKey(2026, STEWART)).lastGame.gameId, "1022600102");

  docs.stored.set("schedules/2026", {
    year: 2026,
    games: FINALS.map((final) => final.game),
  });
  const requests = espn.requests.length;
  docs.stored.set(nameGameDetailsKey(playoff.game.id), { boxScore: playoff.boxScore });
  wait(5);
  await runJob();
  wait(15);
  await runJob();

  assert.equal(docs.stored.get(nameNumbersKey(2026, STEWART)).lastGame.gameId, "1022600201");
  assert.deepEqual(espn.requests.slice(requests), [
    nameEspnStatsRequest(2026, 1),
    nameEspnStatsRequest(2026, 1),
  ]);
});

/**
 * Counts each read of a game's details from here on.
 * @param {ReturnType<typeof createRun>["docs"]} docs
 */
function countBoxScoreReads(docs) {
  /** @type {string[]} */
  const boxScoreReads = [];
  const readDoc = docs.read;
  docs.read = async (/** @type {string} */ key) => {
    if (key.startsWith(nameGameDetailsKey(""))) boxScoreReads.push(key);
    return readDoc(key);
  };
  return boxScoreReads;
}

test("a run reads again only the box score of a final the game-details job has read since", async () => {
  const playoff = FINALS[2];
  const { docs, storage, runJob, wait } = createRun();
  await runJob();
  const boxScoreReads = countBoxScoreReads(docs);

  wait(5);
  await runJob();
  const readsBeforeDetails = boxScoreReads.length;
  await storage.put(nameReadsKey(2026), { [playoff.game.id]: { readAt: NOW } });
  wait(5);
  await runJob();

  assert.equal(readsBeforeDetails, 0);
  assert.deepEqual(boxScoreReads, [nameGameDetailsKey(playoff.game.id)]);
});

test("a final the store keeps no box score of is read again each run, alone", async () => {
  const playoff = FINALS[2];
  const { docs, runJob, wait } = createRun({
    docs: { [nameGameDetailsKey(playoff.game.id)]: null },
  });
  await runJob();
  const boxScoreReads = countBoxScoreReads(docs);

  wait(5);
  await runJob();
  wait(5);
  await runJob();

  assert.deepEqual(boxScoreReads, [
    nameGameDetailsKey(playoff.game.id),
    nameGameDetailsKey(playoff.game.id),
  ]);
});

test("a final's box score a sheet saves after the game-details job gave up on it gives its players their game", async () => {
  const playoff = FINALS[2];
  const { docs, storage, runJob, wait } = createRun({
    docs: { [nameGameDetailsKey(playoff.game.id)]: null },
  });
  await storage.put(nameReadsKey(2026), { [playoff.game.id]: { readAt: NOW } });
  await runJob();
  assert.equal(docs.stored.get(nameNumbersKey(2026, STEWART)).lastGame.gameId, "1022600102");

  docs.stored.set(nameGameDetailsKey(playoff.game.id), { boxScore: playoff.boxScore });
  wait(5);
  await runJob();

  assert.equal(docs.stored.get(nameNumbersKey(2026, STEWART)).lastGame.gameId, "1022600201");
});

test("a season's finals that went to overtime come from the box scores the store keeps", async () => {
  const { docs, runJob } = createRun();
  await runJob();

  assert.deepEqual(docs.stored.get("overtimes/2026"), { season: 2026, games: { 1022600102: 1 } });
});

test("a past season the store keeps is filled once, after the current one, from ESPN's totals alone, and never read again", async () => {
  const { docs, espn, runJob, wait } = createRun();
  await runJob();
  const pastReads = espn.requests.filter((url) => /season=2025/.test(url));

  wait(5);
  await runJob();
  wait(24 * 60);
  await runJob();

  assert.deepEqual(pastReads, [nameEspnStatsRequest(2025, 1)]);
  assert.equal(espn.requests.filter((url) => /season=2025/.test(url)).length, 1);
  const ionescu = await askForPlayer(`id=${IONESCU}&team=NYL&season=2025`, docs);
  assert.equal(ionescu.status, 200);
  assert.ok(ionescu.body.regularSeason.games > 0);
  assert.deepEqual(docs.stored.get(nameRosterKey(2025, "NYL")), KEPT_ROSTERS.rosters[2025].NYL);
});

test("in the season after the Sun moved, the store reads the Comets' roster and not the Sun's, and keeps the Sun's of the season before", async () => {
  const answers = listFullAnswers();
  const sunAnswer = answers[nameEspnRosterRequest("CON", 2026)];
  for (const team of listTeamCodes(2027))
    answers[nameEspnRosterRequest(team, 2027)] = {
      ...(answers[nameEspnRosterRequest(team, 2026)] ?? sunAnswer),
      season: { year: 2027 },
    };
  const { docs, espn, runJob, wait } = createRun({
    answers,
    docs: {
      ...Object.fromEntries(
        listTeamCodes(2026).map((team) => [
          nameRosterKey(2026, team),
          KEPT_ROSTERS.rosters[2026][team],
        ]),
      ),
      "live/current": { season: 2027 },
      "seasons/2027": { year: 2027, games: [], series: [] },
    },
  });

  await runJob();
  wait(5);
  await runJob();

  /** @param {number} season */
  const listIndexedTeams = (season) =>
    [
      ...new Set(
        docs.stored
          .get(namePlayerIndexKey(season))
          .players.map((/** @type {any} */ player) => player.team),
      ),
    ].toSorted();
  assert.deepEqual(listIndexedTeams(2027), listTeamCodes(2027).toSorted());
  assert.deepEqual(listIndexedTeams(2026), listTeamCodes(2026).toSorted());
  assert.deepEqual(docs.stored.get(nameRosterKey(2026, "CON")), KEPT_SUN);
  assert.ok(!docs.stored.has(nameRosterKey(2027, "CON")));
  assert.ok(!espn.requests.includes(nameEspnRosterRequest("CON", 2027)));
});

test("a past season filled from the league's feeds stays filled, and one filled with less is filled again", async () => {
  const leagueFilled =
    "PLAYER_ID PLAYER_NAME GP MIN PTS REB AST STL BLK TOV FGM FGA FG3M FG3A FTM FTA TEAM_ID GAME_ID GAME_DATE WL PLUS_MINUS averages";
  const kept = createRun();
  await kept.storage.put("filled:2025", leagueFilled);
  await kept.runJob();
  assert.deepEqual(
    kept.espn.requests.filter((url) => /season=2025/.test(url)),
    [],
  );

  const refilled = createRun();
  await refilled.storage.put("filled:2025", "PLAYER_ID PTS");
  await refilled.runJob();
  assert.deepEqual(
    refilled.espn.requests.filter((url) => /season=2025/.test(url)),
    [nameEspnStatsRequest(2025, 1)],
  );
  assert.equal(
    await refilled.storage.get("filled:2025"),
    "espn-totals box-scores averages overtimes",
  );
});

test("a past season with a final whose box score the store doesn't keep yet waits for it, reading nothing more from ESPN", async () => {
  const final = describeStoredFinal({
    id: "1022500101",
    start: "2025-07-01T23:30:00Z",
    away: {
      team: "NYL",
      score: 80,
      players: [{ id: IONESCU, ...describeLine("Sabrina Ionescu", 18) }],
    },
    home: { team: "IND", score: 70 },
  });
  const { docs, storage, espn, runJob, wait } = createRun({
    docs: { "schedules/2025": { year: 2025, games: [final.game] } },
  });
  await runJob();
  assert.equal(await storage.get("filled:2025"), undefined);
  assert.equal(docs.stored.get(nameNumbersKey(2025, IONESCU)).lastGame, null);

  docs.stored.set(nameGameDetailsKey(final.game.id), { boxScore: final.boxScore });
  await storage.put(nameReadsKey(2025), { [final.game.id]: { readAt: NOW } });
  wait(61);
  await runJob();

  assert.ok(await storage.get("filled:2025"));
  assert.equal(docs.stored.get(nameNumbersKey(2025, IONESCU)).lastGame.gameId, "1022500101");
  assert.equal(espn.requests.filter((url) => /season=2025/.test(url)).length, 1);
});

test("historical players fill across restarts within their request budget", async () => {
  const { docs, storage, espn } = createRun();
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const before = espn.requests.length;
    const budget = createRequestBudget(espn.fetchImpl, HISTORY_REQUESTS_PER_RUN);
    await createPlayerJob().updateHistory({
      docs,
      storage,
      env: {},
      recordIds: LEAGUE_RECORD_IDS,
      now: () => NOW + attempt * 5 * MINUTE_MS,
      fetchImpl: budget.fetchImpl,
      remainingRequests: budget.remaining,
      createLoadSnapshot: () => async () => null,
    });
    const issued = espn.requests.length - before;
    assert.ok(issued <= HISTORY_REQUESTS_PER_RUN);
    const status = docs.stored.get(HISTORY_STATUS_KEY);
    if (issued) assert.equal(sumCounts(status.feeds), issued);
    assert.equal(status.lastFailure, null);
    assert.equal(Object.hasOwn(status, "leagueReads"), false);
  }
  assert.ok(await storage.get("filled:2025"));
  assert.ok(docs.stored.get(nameRanksKey(2025)));
  assert.deepEqual(espn.requests, [nameEspnStatsRequest(2025, 1)]);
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
  const { docs, espn, runJob } = createRun({ series });
  await runJob();

  assert.deepEqual([isStillPlaying(series, "NYL"), isStillPlaying(series, "IND")], [false, true]);
  assert.deepEqual(
    espn.requests.filter((url) => url === nameInjuriesRequest()),
    [nameInjuriesRequest()],
  );
  /** @param {string} team */
  const listOut = (team) =>
    docs.stored
      .get(nameRosterKey(2026, team))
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
  const answers = listFullAnswers();
  delete answers[nameInjuriesRequest()];
  const { docs, feedFailures, runJob } = createRun({ series, answers });
  await runJob();

  assert.deepEqual(Object.keys(feedFailures.at(-1) ?? {}), ["out"]);
  assert.ok(
    docs.stored
      .get(nameRosterKey(2026, "IND"))
      .players.every((/** @type {any} */ player) => !player.out),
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
  const { espn, runJob } = createRun({ series: [finals] });
  await runJob();

  assert.ok(listTeamCodes(2026).every((team) => !isStillPlaying([finals], team)));
  assert.ok(!espn.requests.includes(nameInjuriesRequest()));
});

/**
 * The ids a season's list of players names on a team.
 * @param {{ players: { id: string, team: string }[] }} index
 * @param {string} team
 */
const listIndexed = (index, team) =>
  index.players
    .filter((player) => player.team === team)
    .map((player) => player.id)
    .sort();

test("each season's list of players names everyone on its rosters, with her team and number", async () => {
  const { docs, runJob } = createRun();
  await runJob();

  const index = docs.stored.get(namePlayerIndexKey(2026));
  const rostered = listTeamCodes(2026).flatMap((team) =>
    docs.stored
      .get(nameRosterKey(2026, team))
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

test("an ESPN roster that lists no one, as in the off-season, leaves the team's saved roster, which the season's list of players lists", async () => {
  const { docs, feedFailures, runJob } = createRun({ answers: listPlayerAnswers() });
  await runJob();

  assert.deepEqual(docs.stored.get(nameRosterKey(2026, "CON")), KEPT_SUN);
  assert.ok(docs.stored.get(nameRosterKey(2026, "NYL")));
  assert.deepEqual(
    listIndexed(docs.stored.get(namePlayerIndexKey(2026)), "CON"),
    KEPT_SUN.players.map((/** @type {any} */ player) => player.id).sort(),
  );
  assert.deepEqual(feedFailures.at(-1) ?? {}, {});
});

test("a roster ESPN doesn't answer leaves the one the store saved, which the next answer replaces", async () => {
  const answers = listFullAnswers();
  const liberty = answers[nameEspnRosterRequest("NYL", 2026)];
  delete answers[nameEspnRosterRequest("NYL", 2026)];
  const saved = { team: "NYL", season: 2026, coach: null, players: [] };
  const { docs, feedFailures, runJob, wait } = createRun({
    answers,
    docs: { [nameRosterKey(2026, "NYL")]: saved },
  });
  await runJob();

  assert.deepEqual(docs.stored.get(nameRosterKey(2026, "NYL")), saved);
  assert.deepEqual(Object.keys(feedFailures.at(-1) ?? {}), ["roster"]);
  assert.deepEqual(listIndexed(docs.stored.get(namePlayerIndexKey(2026)), "NYL"), []);

  answers[nameEspnRosterRequest("NYL", 2026)] = liberty;
  wait(6 * 60);
  await runJob();

  assert.equal(docs.stored.get(nameRosterKey(2026, "NYL")).players.length, 15);
  assert.equal(listIndexed(docs.stored.get(namePlayerIndexKey(2026)), "NYL").length, 15);
});

test("once the finals are decided, a roster the store keeps stays the season's, unread, while a team with none still reads ESPN's", async () => {
  /** @type {any} */
  const finals = {
    round: 3,
    top: { team: "NYL", seed: 8, wins: 3 },
    bottom: { team: "LVA", seed: 3, wins: 1 },
    winner: "NYL",
  };
  const saved = { team: "NYL", season: 2026, coach: null, players: [] };
  const { docs, espn, feedFailures, runJob } = createRun({
    series: [finals],
    docs: { [nameRosterKey(2026, "NYL")]: saved },
  });
  await runJob();

  assert.deepEqual(docs.stored.get(nameRosterKey(2026, "NYL")), saved);
  assert.ok(!espn.requests.includes(nameEspnRosterRequest("NYL", 2026)));
  assert.ok(docs.stored.get(nameRosterKey(2026, "IND")).players.length > 0);
  assert.ok(docs.stored.get(namePlayerIndexKey(2026)));
  assert.deepEqual(feedFailures.at(-1) ?? {}, {});
});

test("a roster ESPN answers for another season is turned away, leaving the one the store saved", async () => {
  const answers = listFullAnswers();
  answers[nameEspnRosterRequest("NYL", 2026)] = {
    ...answers[nameEspnRosterRequest("NYL", 2026)],
    season: { year: 2027 },
  };
  const { docs, feedFailures, runJob } = createRun({ answers });
  await runJob();

  assert.equal(docs.stored.get(nameRosterKey(2026, "NYL")), undefined);
  assert.deepEqual(Object.keys(feedFailures.at(-1) ?? {}), ["roster"]);
});

test("a player whose facts ESPN garbles keeps her saved entry, while her teammates take ESPN's", async () => {
  const first = createRun();
  await first.runJob();
  const saved = first.docs.stored.get(nameRosterKey(2026, "NYL"));
  const answers = listFullAnswers();
  const request = nameEspnRosterRequest("NYL", 2026);
  answers[request] = {
    ...answers[request],
    athletes: answers[request].athletes.map((/** @type {any} */ athlete) =>
      athlete.id === STEWART
        ? { ...athlete, dateOfBirth: "2099-01-01T08:00Z" }
        : { ...athlete, jersey: "99" },
    ),
  };
  const { docs, runJob } = createRun({
    answers,
    docs: { [nameRosterKey(2026, "NYL")]: saved },
  });
  await runJob();

  const players = docs.stored.get(nameRosterKey(2026, "NYL")).players;
  const stewart = players.find((/** @type {any} */ player) => player.id === STEWART);
  assert.deepEqual(
    stewart,
    saved.players.find((/** @type {any} */ player) => player.id === STEWART),
  );
  assert.ok(
    players
      .filter((/** @type {any} */ player) => player.id !== STEWART)
      .every((/** @type {any} */ player) => player.number === "99"),
  );
  assert.match(docs.stored.get(STATUS_KEY).lastFailure.message, /NYL's 2026 roster player/);
});

test("a past season filled before the store kept its list of players gets one from its saved rosters, reading nothing from ESPN", async () => {
  const rosters = Object.fromEntries(
    listTeamCodes(2025).map((team) => [
      nameRosterKey(2025, team),
      { ...KEPT_ROSTERS.rosters[2026][team], season: 2025 },
    ]),
  );
  const { docs, storage, espn, runJob } = createRun({ docs: rosters });
  await storage.put("filled:2025", "espn-totals box-scores averages overtimes");

  await runJob();

  const index = docs.stored.get(namePlayerIndexKey(2025));
  assert.equal(
    index.players.length,
    sumCounts(
      Object.fromEntries(
        listTeamCodes(2025).map((team) => [
          team,
          rosters[nameRosterKey(2025, team)].players.length,
        ]),
      ),
    ),
  );
  assert.deepEqual(
    espn.requests.filter((url) => /season=2025/.test(url)),
    [],
  );
});

/**
 * A ledger that named each 2026 player by the league's id, as the store did before ESPN, minting
 * each one an id of the store's own, with the facts the league's rosters gave.
 */
async function createLeagueLedger() {
  const { ctx } = createDurableObjectContext();
  const byLeague = createIdentityLookup(ctx.storage, "wnba", {
    readNativeVendor: async () => "wnba",
  });
  const players = Object.values(KEPT_ROSTERS.rosters[2026]).flatMap((/** @type {any} */ roster) =>
    roster.players.map((/** @type {any} */ player) => ({
      vendorId: player.id,
      facts: {
        firstName: player.firstName,
        lastName: player.lastName,
        team: roster.team,
        number: player.number,
        season: 2026,
      },
    })),
  );
  const minted = await byLeague.nameStoreIds("player", players);
  const identityLookup = createIdentityLookup(ctx.storage, "wnba", {
    readNativeVendor: async () => ESPN_VENDOR,
    formerVendors: ["wnba"],
  });
  return { identityLookup, minted };
}

/**
 * A roster the store kept from the league, as a store that moved to minted ids keeps it.
 * @param {any} roster
 * @param {Map<string, string>} minted
 */
const renameRoster = (roster, minted) => ({
  ...roster,
  players: roster.players.map((/** @type {any} */ player) => ({
    ...player,
    id: minted.get(player.id),
  })),
});

test("a store keeping minted ids keeps each player ESPN names under the id the league's records gave her, matched by her team and number", async () => {
  const { identityLookup, minted } = await createLeagueLedger();
  const leagueStewart = KEPT_ROSTERS.rosters[2026].NYL.players.find(
    (/** @type {any} */ player) => player.lastName === "Stewart",
  );
  const stewart = /** @type {string} */ (minted.get(leagueStewart.id));
  const final = describeStoredFinal({
    id: "1022600101",
    start: "2026-07-01T23:30:00Z",
    away: {
      team: "NYL",
      score: 90,
      players: [{ id: stewart, ...describeLine("Breanna Stewart", 25) }],
    },
    home: { team: "IND", score: 85 },
  });
  const { docs, runJob } = createRun({
    identityLookup,
    docs: {
      ...Object.fromEntries(
        listTeamCodes(2026).map((team) => [
          nameRosterKey(2026, team),
          renameRoster(KEPT_ROSTERS.rosters[2026][team], minted),
        ]),
      ),
      ...describeFinalDocs(2026, [final]),
    },
  });
  await runJob();

  assert.ok(isMintedId("player", stewart));
  assert.equal(await identityLookup.read("player", ESPN_VENDOR, STEWART), stewart);
  const numbers = docs.stored.get(nameNumbersKey(2026, stewart));
  assert.equal(numbers.totals.GP, 42);
  assert.equal(numbers.lastGame.gameId, "1022600101");
  const onRoster = docs.stored
    .get(nameRosterKey(2026, "NYL"))
    .players.find((/** @type {any} */ player) => player.id === stewart);
  assert.equal(onRoster.debut, 2016);
  const keys = [...docs.stored.keys()].filter((key) => key.startsWith("players/2026-"));
  assert.ok(keys.length > 0);
  for (const key of keys) assert.ok(isMintedId("player", key.slice("players/2026-".length)), key);
});

test("a player ESPN's totals name but none of its rosters lists keeps the id the league's records gave her, matched by her team and her number on the roster the store kept", async () => {
  const { identityLookup, minted } = await createLeagueLedger();
  const { runJob } = createRun({
    identityLookup,
    answers: listPlayerAnswers(),
    docs: { [nameRosterKey(2026, "CON")]: renameRoster(KEPT_SUN, minted) },
  });
  await runJob();

  const keptIds = new Map(
    KEPT_SUN.players.map((/** @type {any} */ player) => [readPlayerName(player), player.id]),
  );
  const sun = ESPN_TOTALS.totals[2026].athletes.filter(
    (/** @type {any} */ entry) =>
      findTeamCodeByEspnId(entry.athlete.teamId) === "CON" &&
      keptIds.has(readPlayerName(entry.athlete)),
  );
  assert.ok(sun.length > 0);
  for (const { athlete } of sun)
    assert.equal(
      await identityLookup.read("player", ESPN_VENDOR, athlete.id),
      minted.get(keptIds.get(readPlayerName(athlete))),
      athlete.displayName,
    );
});

test("totals ESPN hasn't answered leave the rosters saved, and the sheets saying Try again until it does", async () => {
  const answers = listFullAnswers();
  delete answers[nameEspnStatsRequest(2026, 1)];
  const { docs, runJob } = createRun({ answers });
  await runJob();

  assert.equal(docs.stored.get(nameRanksKey(2026)), undefined);
  assert.equal((await askForRoster("team=NYL&season=2026", docs)).status, 200);
  const player = await askForPlayer(`id=${STEWART}&team=NYL&season=2026`, docs);
  assert.equal(player.status, 503);
  assert.equal(player.body.error.code, "not_ready");
});

test("a player ESPN's totals give no first or last name keeps her numbers, named by her one name, beside everyone else's", async () => {
  const answers = listFullAnswers();
  const totals = structuredClone(ESPN_TOTALS.totals[2026]);
  const boxScored = new Set(
    FINALS.flatMap((final) =>
      [final.boxScore.away, final.boxScore.home].flatMap((side) =>
        side.players.map((/** @type {any} */ player) => player.id),
      ),
    ),
  );
  const { athlete } = totals.athletes.find(
    (/** @type {any} */ entry) => !boxScored.has(String(entry.athlete.id)),
  );
  const [firstName, ...lastNames] = athlete.displayName.split(" ");
  Object.assign(athlete, { firstName: "", lastName: "" });
  answers[nameEspnStatsRequest(2026, 1)] = totals;
  const { docs, feedFailures, runJob } = createRun({ answers });
  await runJob();

  assert.deepEqual(feedFailures.at(-1) ?? {}, {});
  assert.deepEqual(docs.stored.get(nameNumbersKey(2026, String(athlete.id))).name, {
    firstName,
    lastName: lastNames.join(" "),
  });
  assert.ok(docs.stored.get(nameRanksKey(2026)));
});

test("numbers that fail to save leave the season's rosters and its list of players saved", async () => {
  const { docs, runJob } = createRun();
  const write = docs.write;
  docs.write = async (key, doc) => {
    if (key === nameNumbersKey(2026, STEWART)) throw new Error("The store refused a write");
    return write(key, doc);
  };
  await runJob();

  assert.ok(docs.stored.get(nameRosterKey(2026, "NYL")));
  assert.ok(docs.stored.get(namePlayerIndexKey(2026)));
});

test("a season whose first game is yet to end has no one's totals, unasked of ESPN, so a player's sheet opens", async () => {
  const answers = listFullAnswers();
  delete answers[nameEspnStatsRequest(2026, 1)];
  const scheduled = FINALS.map((final) => ({ ...final.game, state: "scheduled" }));
  const { docs, espn, feedFailures, runJob } = createRun({
    answers,
    docs: { "schedules/2026": { year: 2026, games: scheduled } },
  });
  await runJob();

  assert.ok(!espn.requests.includes(nameEspnStatsRequest(2026, 1)));
  assert.ok(docs.stored.get(nameRanksKey(2026)));
  assert.deepEqual(feedFailures.at(-1) ?? {}, {});
  assert.equal((await askForPlayer(`id=${STEWART}&team=NYL&season=2026`, docs)).status, 200);
});

test("an ESPN roster that lists no one saves the team's roster as empty where the store keeps none, so the season's list of players saves", async () => {
  const { docs, runJob } = createRun({
    answers: listPlayerAnswers(),
    docs: { [nameRosterKey(2026, "CON")]: null },
  });
  await runJob();

  assert.deepEqual(docs.stored.get(nameRosterKey(2026, "CON")).players, []);
  assert.equal((await askForRoster("team=CON&season=2026", docs)).status, 200);
  assert.deepEqual(listIndexed(docs.stored.get(namePlayerIndexKey(2026)), "CON"), []);
  assert.equal(listIndexed(docs.stored.get(namePlayerIndexKey(2026)), "NYL").length, 15);
});

test("totals ESPN answers for another season are turned away", async () => {
  const answers = listFullAnswers();
  answers[nameEspnStatsRequest(2026, 1)] = ESPN_TOTALS.totals[2025];
  const { docs, feedFailures, runJob } = createRun({ answers });
  await runJob();

  assert.equal(docs.stored.get(nameRanksKey(2026)), undefined);
  assert.ok(Object.keys(feedFailures.at(-1) ?? {}).includes("totals"));
});

test("a feed that stops answering leaves what the store saved from it", async () => {
  const answers = listFullAnswers();
  const { docs, runJob, wait, endGames } = createRun({ answers });
  await runJob();
  const ranks = docs.stored.get(nameRanksKey(2026));
  const writes = docs.writes.length;

  delete answers[nameEspnStatsRequest(2026, 1)];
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
  const { docs, espn, runJob, wait, endGames } = createRun();
  await runJob();

  const first = docs.stored.get(STATUS_KEY);
  assert.equal(first.ranAt, new Date(NOW).toISOString());
  assert.equal(first.requests + docs.stored.get(HISTORY_STATUS_KEY).requests, espn.requests.length);
  assert.deepEqual(first.feeds, { totals: 1, roster: listTeamCodes(2026).length, out: 1 });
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
  assert.equal(Object.hasOwn(first, "leagueReads"), false);
  assert.deepEqual(docs.stored.get(HISTORY_STATUS_KEY).pastSeason, {
    season: 2025,
    isWhole: true,
  });
  assert.equal(first.lastFailure, null);

  await endGames(2);
  wait(5);
  const beforeFinal = espn.requests.length;
  await runJob();

  const afterFinal = docs.stored.get(STATUS_KEY);
  assert.equal(afterFinal.requests, espn.requests.length - beforeFinal);
  assert.deepEqual(afterFinal.feeds, { totals: 1 });
  assert.deepEqual(afterFinal.saved, {});
});

test("the status keeps a run's failure, with when it ran, until another run fails", async () => {
  const answers = listFullAnswers();
  const totals = answers[nameEspnStatsRequest(2026, 1)];
  delete answers[nameEspnStatsRequest(2026, 1)];
  const { docs, runJob, wait, endGames } = createRun({ answers });
  await runJob();

  const failed = docs.stored.get(STATUS_KEY).lastFailure;
  assert.equal(failed.at, new Date(NOW).toISOString());
  assert.match(failed.message, /^Reading 2026's regular-season totals failed: /);

  answers[nameEspnStatsRequest(2026, 1)] = totals;
  await endGames(2);
  wait(5);
  await runJob();

  assert.ok(docs.stored.get(nameRanksKey(2026)));
  assert.deepEqual(docs.stored.get(STATUS_KEY).lastFailure, failed);
});

test("live runs list the past seasons for their rosters' debuts once, since past rosters don't change", async () => {
  const job = createPlayerJob();
  const { docs, wait, createContext } = createRun({ job });
  const runLive = () => job.updateStore({ ...createContext(), saveFeedFailures: async () => {} });
  for (let run = 0; run < 4; run += 1) {
    wait(6 * 60);
    await runLive();
  }

  assert.deepEqual(docs.lists, ["seasons"]);
});

test("once every past season is filled, a history run lists the seasons again only when the current one changes", async () => {
  const job = createPlayerJob();
  const { docs, storage, runJob, createContext, wait } = createRun({ job });
  const runHistory = () => job.updateHistory(createContext());
  await runJob();
  wait(5);
  await runJob();
  const listings = docs.lists.length;

  wait(5);
  await runHistory();
  wait(24 * 60);
  await runHistory();
  assert.equal(docs.lists.length, listings);

  docs.stored.set("live/current", { season: 2027 });
  docs.stored.set("seasons/2027", { year: 2027, games: [], series: [] });
  wait(5);
  await runHistory();

  assert.deepEqual(docs.lists.slice(listings), ["seasons"]);
  assert.ok(await storage.get("filled:2026"));
});

test("past seasons filled with other documents are listed again", async () => {
  const job = createPlayerJob();
  const { docs, storage, createContext } = createRun({ job });
  await storage.put("allFilled", "2026 PLAYER_ID PTS");

  await job.updateHistory(createContext());

  assert.deepEqual(docs.lists, ["seasons"]);
});

test("a run that spends its last request on a past season's totals leaves the season for the next run", async () => {
  const { docs, storage, espn, createContext } = createRun();
  const budget = createRequestBudget(espn.fetchImpl, 0);
  await createPlayerJob().updateHistory({
    ...createContext(),
    fetchImpl: budget.fetchImpl,
    remainingRequests: budget.remaining,
  });

  assert.equal(await storage.get("filled:2025"), undefined);
  assert.deepEqual(espn.requests, []);
  assert.equal(docs.stored.get(nameRanksKey(2025)), undefined);
  assert.equal(docs.stored.get(HISTORY_STATUS_KEY)?.lastFailure ?? null, null);

  const nextBudget = createRequestBudget(espn.fetchImpl, HISTORY_REQUESTS_PER_RUN);
  await createPlayerJob().updateHistory({
    ...createContext(),
    now: () => NOW + 5 * MINUTE_MS,
    fetchImpl: nextBudget.fetchImpl,
    remainingRequests: nextBudget.remaining,
  });
  assert.ok(await storage.get("filled:2025"));
});
