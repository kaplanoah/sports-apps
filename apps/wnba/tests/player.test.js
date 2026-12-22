import test from "node:test";
import assert from "node:assert/strict";
import { nameIdentityModeKey } from "../../../shared/worker/identity.js";
import { CURRENT_SEASON_PATH } from "../../../shared/page/store-path.js";
import { readEspnPlayerStats } from "../../../shared/worker/espn-adapter.js";
import { createIdentityDocuments } from "../../../shared/worker/identity-documents.js";
import { createPlayerServer } from "../worker/src/player.js";
import {
  FULL_SEASON_GAMES,
  countSeasonGames,
  describeGameLogs,
  describePlayerNumbers,
  describeRanks,
  describeRegularSeason,
  describeTotals,
  nameNumbersKey,
  nameRanksKey,
} from "../worker/src/adapters/player.js";
import { describeRoster, nameRosterKey } from "../worker/src/adapters/roster.js";
import { listOutPlayers, nameInjuriesRequest } from "../worker/src/injuries.js";
import { identityPolicy } from "../worker/src/identity-policy.js";
import { createReadDetail } from "../worker/src/detail-reads.js";
import {
  ESPN_ROSTERS,
  ESPN_TOTALS,
  KEPT_ROSTERS,
  describeStoredFinal,
  listPlayerAnswers,
  readEspnTeamRoster,
} from "./player-fixtures.js";
import { assertErrorAnswer } from "../../../tests/error-answer.js";
import { createDurableObjectContext } from "../../../tests/durable-object-context.js";
import { createJobStorage } from "../../../tests/job-context.js";

const NOW = Date.parse(ESPN_ROSTERS.recordedAt);
const STEWART = "2998928";
const IONESCU = "4066533";
const FIEBICH = "4683006";
const BALOGUN = "4398589";
// Ionescu's id on the Liberty's 2025 roster, which the store kept from the league's feeds.
const KEPT_IONESCU = "1629477";

/** @param {number} season */
const readStatsPlayers = (season) => readEspnPlayerStats(ESPN_TOTALS.totals[season]).players;

/**
 * Every player's totals in a season, by ESPN's id for her.
 * @param {number} season
 */
const indexTotals = (season) =>
  new Map(readStatsPlayers(season).map((player) => [player.id, describeTotals(player)]));

/** @param {number} season */
const readRanks = (season) => describeRanks([...indexTotals(season).values()], FULL_SEASON_GAMES);

/**
 * A line of a box score, with her shooting, steals, blocks, and turnovers.
 * @param {string} id
 * @param {string} firstName
 * @param {string} lastName
 * @param {Record<string, any>} line
 */
const describeLine = (id, firstName, lastName, line) => ({
  id,
  firstName,
  lastName,
  minutes: 36,
  rebounds: 2,
  assists: 3,
  fouls: 1,
  stats: {
    fieldGoals: [6, 13],
    threePointers: [1, 3],
    freeThrows: [6, 6],
    steals: 3,
    blocks: 3,
    turnovers: 2,
  },
  ...line,
});

// Two of the Liberty's 2026 finals, the second in the playoffs, which the store keeps box scores
// for.
const FINALS = [
  describeStoredFinal({
    id: "1022600101",
    start: "2026-06-10T23:30:00Z",
    away: {
      team: "NYL",
      score: 87,
      players: [describeLine(STEWART, "Breanna", "Stewart", { points: 25 })],
    },
    home: { team: "IND", score: 76 },
  }),
  describeStoredFinal({
    id: "1022600201",
    start: "2026-09-14T23:30:00Z",
    round: 1,
    away: { team: "PHX", score: 92 },
    home: {
      team: "NYL",
      score: 82,
      players: [describeLine(STEWART, "Breanna", "Stewart", { points: 19, minutes: 40 })],
    },
  }),
];

/**
 * The Liberty's 2026 roster as the store saves it from ESPN's, each player under ESPN's id.
 */
function describeLibertyRoster() {
  const espnRoster = readEspnTeamRoster("NYL");
  const outPlayers = listOutPlayers(listPlayerAnswers()[nameInjuriesRequest()]).NYL;
  return describeRoster({
    team: "NYL",
    season: 2026,
    espnRoster,
    ids: new Map(espnRoster.players.map((player) => [player.id, player.id])),
    debuts: new Map(),
    played: new Set(indexTotals(2026).keys()),
    outPlayers,
    now: NOW,
    kept: null,
    onPlayerFailure: () => {},
  });
}

/**
 * The documents the store keeps for 2026's players, each under ESPN's id for her.
 */
function describeCurrentDocs() {
  const games = FINALS.map(({ game }) => game);
  const { logs } = describeGameLogs(
    games,
    new Map(FINALS.map(({ game, boxScore }) => [game.id, boxScore])),
  );
  /** @type {Record<string, any>} */
  const docs = {
    [CURRENT_SEASON_PATH]: { season: 2026 },
    [nameRanksKey(2026)]: readRanks(2026),
    [nameRosterKey(2026, "NYL")]: describeLibertyRoster(),
  };
  for (const player of readStatsPlayers(2026))
    docs[nameNumbersKey(2026, player.id)] = describePlayerNumbers({
      name: { firstName: player.firstName, lastName: player.lastName },
      totals: describeTotals(player),
      log: logs.get(player.id) ?? null,
    });
  return docs;
}

/**
 * The documents the store keeps for the Liberty's 2025 season, under the ids of the roster it kept
 * from the league's feeds.
 */
function describePastDocs() {
  const roster = KEPT_ROSTERS.rosters[2025].NYL;
  const ionescu = readStatsPlayers(2025).find((player) => player.id === IONESCU);
  assert.ok(ionescu);
  return {
    [nameRanksKey(2025)]: readRanks(2025),
    [nameRosterKey(2025, "NYL")]: roster,
    [nameNumbersKey(2025, KEPT_IONESCU)]: describePlayerNumbers({
      name: { firstName: "Sabrina", lastName: "Ionescu" },
      totals: describeTotals(ionescu),
      log: null,
    }),
  };
}

/**
 * Asks for a player's sheet from a store that keeps `docs`.
 * @param {string} query
 * @param {Record<string, any>} [docs]
 */
async function askForPlayer(query, docs = describeCurrentDocs()) {
  const response = await createPlayerServer().servePlayer(
    new URL(`https://wnba.test/player?${query}`),
    async (key) => docs[key] ?? null,
  );
  return { status: response.status, body: await response.json() };
}

/**
 * Each ranked stat as its key, her rank, and how many are ranked.
 * @param {any} regularSeason
 */
const listRanks = (regularSeason) =>
  regularSeason.stats.map((/** @type {any} */ stat) => [stat.key, stat.rank, stat.count]);

test("a player's sheet has her facts from her roster, her last game with its score, and her points in each playoff game", async () => {
  const { status, body } = await askForPlayer(`id=${STEWART}&team=NYL&season=2026`);

  assert.equal(status, 200);
  assert.deepEqual([body.firstName, body.lastName], ["Breanna", "Stewart"]);
  assert.deepEqual([body.facts.number, body.facts.college, body.facts.age], ["30", "UConn", 32]);
  assert.deepEqual(body.lastGame, {
    gameId: "1022600201",
    day: "2026-09-14",
    isPlayoffs: true,
    isWin: false,
    teamScore: 82,
    opponentScore: 92,
    points: 19,
    rebounds: 2,
    assists: 3,
    minutes: 40,
    steals: 3,
    blocks: 3,
    turnovers: 2,
    fieldGoalsMade: 6,
    fieldGoalsAttempted: 13,
    threesMade: 1,
    threesAttempted: 3,
    freeThrowsMade: 6,
    freeThrowsAttempted: 6,
  });
  assert.deepEqual(body.playoffPoints, { 1022600201: 19 });
});

test("her regular season has her averages and her rank in each stat among the players who meet the WNBA's rule for its leaders, with each of their numbers from the lowest", async () => {
  const { body } = await askForPlayer(`id=${STEWART}&team=NYL&season=2026`);
  const season = body.regularSeason;

  assert.deepEqual([season.games, season.gamesNeeded], [42, 31]);
  assert.equal(season.averages.points.toFixed(1), "20.8");
  assert.deepEqual(listRanks(season), [
    ["points", 7, 125],
    ["rebounds", 10, 125],
    ["assists", 26, 125],
    ["steals", 18, 125],
    ["blocks", 9, 125],
    ["turnovers", 100, 125],
    ["fieldGoalShare", 28, 71],
    ["threeShare", 76, 76],
    ["freeThrowShare", 27, 68],
  ]);
  const points = season.stats[0];
  assert.equal(points.values.length, 125);
  assert.ok(
    points.values.every(
      (/** @type {number} */ value, /** @type {number} */ index) =>
        index === 0 || value >= points.values[index - 1],
    ),
  );
});

test("her turnovers rank from the fewest, among the same players as her other averages", async () => {
  const { body } = await askForPlayer(`id=${STEWART}&team=NYL&season=2026`);
  const turnovers = body.regularSeason.stats.find(
    (/** @type {any} */ stat) => stat.key === "turnovers",
  );

  assert.equal(turnovers.value.toFixed(2), "2.02");
  const fewer = turnovers.values.filter(
    (/** @type {number} */ each) => each < turnovers.value - 0.001,
  );
  assert.equal(turnovers.rank, 1 + fewer.length);
});

test("totals saved before the store kept turnovers show none, and the other stats as before", async () => {
  const docs = describeCurrentDocs();
  const key = nameNumbersKey(2026, STEWART);
  const { TOV, ...totals } = docs[key].totals;
  const { turnovers, ...lastGame } = docs[key].lastGame;
  docs[key] = { ...docs[key], totals, lastGame };

  const { body } = await askForPlayer(`id=${STEWART}&team=NYL&season=2026`, docs);

  assert.equal(body.lastGame.turnovers, undefined);
  assert.ok(body.regularSeason.stats.every((/** @type {any} */ stat) => stat.key !== "turnovers"));
  assert.equal(body.regularSeason.stats.length, 8);
});

test("a player short of the rule's games has no rank, but where she made enough shots for a percentage", async () => {
  const { body } = await askForPlayer(`id=${FIEBICH}&team=NYL&season=2026`);

  assert.equal(body.regularSeason.games, 21);
  assert.deepEqual(
    listRanks(body.regularSeason).filter(([, rank]) => rank !== null),
    [["threeShare", 7, 76]],
  );
});

test("each stat says how far she is toward the rule for it: the games or the season's total, whichever is nearer, or for a percentage the shots made", async () => {
  const { body } = await askForPlayer(`id=${FIEBICH}&team=NYL&season=2026`);
  const progress = Object.fromEntries(
    body.regularSeason.stats.map((/** @type {any} */ stat) => [stat.key, stat.progress]),
  );
  assert.deepEqual(progress, {
    points: 0.67,
    rebounds: 0.67,
    assists: 0.67,
    steals: 0.67,
    blocks: 0.67,
    turnovers: 0.67,
    fieldGoalShare: 0.54,
    threeShare: 1.16,
    freeThrowShare: 0.52,
  });

  const fiebich = indexTotals(2026).get(FIEBICH);
  assert.ok(fiebich);
  const scorer = describeRegularSeason({ ...fiebich, GP: 10, PTS: 400 }, readRanks(2026));
  assert.equal(scorer?.stats.find((stat) => stat.key === "points")?.progress, 0.76);
});

test("part way through a season the rule asks for its share of the games the most played team has played", () => {
  const everyone = [...indexTotals(2026).values()];
  const stewart = indexTotals(2026).get(STEWART) ?? null;
  const before = describeRegularSeason(stewart, describeRanks(everyone, FULL_SEASON_GAMES));
  const midway = describeRegularSeason(stewart, describeRanks(everyone, 20));

  assert.ok(midway && before);
  assert.deepEqual([before.gamesNeeded, midway.gamesNeeded], [31, 15]);
  assert.ok(midway.stats[0].count > before.stats[0].count);
});

test("the season's games so far are the most regular-season finals any team has played, leaving out the playoffs and the All-Star Game", () => {
  const regular = (
    /** @type {string} */ id,
    /** @type {string} */ away,
    /** @type {string} */ home,
  ) =>
    describeStoredFinal({
      id,
      start: "2026-06-10T23:30:00Z",
      away: { team: away, score: 80 },
      home: { team: home, score: 70 },
    }).game;
  const games = [
    regular("1022600101", "NYL", "IND"),
    regular("1022600102", "NYL", "LVA"),
    regular("1022600103", "IND", "LVA"),
    regular("1022600104", "IND", "PHX"),
    describeStoredFinal({
      id: "1022600201",
      start: "2026-09-14T23:30:00Z",
      round: 1,
      away: { team: "IND", score: 80 },
      home: { team: "PHX", score: 70 },
    }).game,
    describeStoredFinal({
      id: "1022600301",
      start: "2026-07-18T23:30:00Z",
      allStar: true,
      away: { team: "NYL", score: 80 },
      home: { team: "IND", score: 70 },
    }).game,
  ];

  assert.equal(countSeasonGames(games), 3);
  assert.equal(countSeasonGames([]), 0);
});

test("a game she played less than a minute of, which a box score writes as 0 minutes, is her last game and counts her playoff points", () => {
  const { game, boxScore } = describeStoredFinal({
    id: "1022600201",
    start: "2026-09-14T23:30:00Z",
    round: 1,
    away: {
      team: "NYL",
      score: 80,
      players: [{ id: STEWART, firstName: "Breanna", lastName: "Stewart", minutes: 0, points: 2 }],
    },
    home: { team: "IND", score: 77 },
  });
  const log = describeGameLogs([game], new Map([[game.id, boxScore]])).logs.get(STEWART) ?? null;

  const numbers = describePlayerNumbers({ name: null, totals: null, log });

  assert.deepEqual([numbers.lastGame?.gameId, numbers.lastGame?.minutes], [game.id, 0]);
  assert.deepEqual(numbers.playoffPoints, { [game.id]: 2 });
});

test("her numbers take her name as the statistics write it, and her box scores' only without one", () => {
  const { game, boxScore } = describeStoredFinal({
    id: "1022600202",
    start: "2026-06-14T23:30:00Z",
    away: {
      team: "NYL",
      score: 80,
      players: [{ id: STEWART, firstName: "Stewie", lastName: "Stewart", minutes: 30, points: 20 }],
    },
    home: { team: "IND", score: 77 },
  });
  const log = describeGameLogs([game], new Map([[game.id, boxScore]])).logs.get(STEWART) ?? null;
  const name = { firstName: "Breanna", lastName: "Stewart" };

  assert.deepEqual(describePlayerNumbers({ name, totals: null, log }).name, name);
  assert.deepEqual(describePlayerNumbers({ name: null, totals: null, log }).name, {
    firstName: "Stewie",
    lastName: "Stewart",
  });
});

test("a player who hasn't played has her facts and no games", async () => {
  const { status, body } = await askForPlayer(`id=${BALOGUN}&team=NYL&season=2026`);

  assert.equal(status, 200);
  assert.deepEqual([body.lastName, body.facts.college], ["Balogun", "Duke"]);
  assert.deepEqual([body.lastGame, body.regularSeason], [null, null]);

  const fiebich = indexTotals(2026).get(FIEBICH);
  assert.ok(fiebich);
  assert.equal(describeRegularSeason({ ...fiebich, GP: 0 }, readRanks(2026)), null);
});

test("a past season's sheet has that season's roster and ranks", async () => {
  const docs = { ...describeCurrentDocs(), ...describePastDocs() };
  const { body } = await askForPlayer(`id=${KEPT_IONESCU}&team=NYL&season=2025`, docs);

  assert.deepEqual([body.season, body.facts.age, body.lastGame], [2025, 27, null]);
  assert.equal(body.regularSeason.games, 38);
  assert.deepEqual(listRanks(body.regularSeason)[0], ["points", 10, 104]);
});

test("a sheet asked for with no season shows the store's current season, whatever the calendar's year, and says to try again before the store saves one", async () => {
  const docs = { ...describeCurrentDocs(), ...describePastDocs() };
  docs[CURRENT_SEASON_PATH] = { season: 2025 };
  const { status, body } = await askForPlayer(`id=${KEPT_IONESCU}&team=NYL`, docs);
  assert.deepEqual([status, body.season], [200, 2025]);

  delete docs[CURRENT_SEASON_PATH];
  await assertErrorAnswer(
    await askForPlayer(`id=${KEPT_IONESCU}&team=NYL`, docs),
    503,
    "not_ready",
  );
});

test("a player asked for with no id, team, or real season, or one the store has no numbers or roster place for, says why", async () => {
  await assertErrorAnswer(await askForPlayer("id=..%2Fx&team=NYL"), 400, "invalid_argument");
  for (const query of [
    `id=${STEWART}&team=XYZ`,
    `id=${STEWART}&team=NYL&season=1990`,
    "id=status&team=NYL",
  ])
    await assertErrorAnswer(await askForPlayer(query), 400, "invalid_argument");
  await assertErrorAnswer(await askForPlayer("id=1&team=NYL&season=2026"), 404, "not_found");
});

test("before the store saves the season's players, the sheet says to try again, and a past season it hasn't filled says it isn't available yet", async () => {
  const docs = describeCurrentDocs();
  delete docs[nameRanksKey(2026)];
  await assertErrorAnswer(
    await askForPlayer(`id=${STEWART}&team=NYL&season=2026`, docs),
    503,
    "not_ready",
  );
  const past = await askForPlayer(`id=${KEPT_IONESCU}&team=NYL&season=2025`);
  assert.equal(past.status, 409);
});

// The ID the ledger mints for Stewart once the store names its players by minted IDs.
const MINTED_STEWART = "p_3c81d9e04a7b";
// Stewart's id in the league's own feeds, which old links name her by.
const LEAGUE_STEWART = "1627668";

/**
 * A ledger naming Stewart by her minted ID, with ESPN's ID for her and the league's kept as two
 * more.
 */
async function mintStewart() {
  const { ctx } = createDurableObjectContext();
  const identities = createIdentityDocuments(ctx.storage, identityPolicy);
  const facts = { id: MINTED_STEWART, firstName: "Breanna", lastName: "Stewart", team: "NYL" };
  await identities.lookup.save(
    [
      { vendor: "wnba", vendorId: LEAGUE_STEWART },
      { vendor: "espn", vendorId: STEWART },
    ].map(({ vendor, vendorId }) => ({
      type: "player",
      vendor,
      vendorId,
      internalId: MINTED_STEWART,
      facts,
      evidence: { method: "existing-id" },
    })),
  );
  await ctx.storage.put(nameIdentityModeKey(identityPolicy.league), "internal");
  return identities.recordIds;
}

/**
 * The store's 2026 documents with Stewart under her minted ID.
 */
function describeMintedDocs() {
  const docs = describeCurrentDocs();
  docs[nameNumbersKey(2026, MINTED_STEWART)] = docs[nameNumbersKey(2026, STEWART)];
  delete docs[nameNumbersKey(2026, STEWART)];
  const roster = docs[nameRosterKey(2026, "NYL")];
  docs[nameRosterKey(2026, "NYL")] = {
    ...roster,
    players: roster.players.map((/** @type {any} */ player) =>
      player.id === STEWART ? { ...player, id: MINTED_STEWART } : player,
    ),
  };
  return docs;
}

test("a link naming her by ESPN's ID or the league's opens her sheet under her minted ID", async () => {
  const recordIds = await mintStewart();
  const docs = describeMintedDocs();
  const readDetail = createReadDetail(
    /** @type {any} */ ({
      docs: { read: async (/** @type {string} */ key) => docs[key] ?? null },
      fetchImpl: async () => new Response("Not found", { status: 404 }),
      now: () => NOW,
      storage: createJobStorage(),
      recordIds,
      identityLookup: null,
    }),
  );
  const { body: byMinted } = await askForPlayer(`id=${MINTED_STEWART}&team=NYL&season=2026`, docs);

  for (const id of [LEAGUE_STEWART, STEWART]) {
    const response = await readDetail(
      new URL(`https://app.example/player?id=${id}&team=NYL&season=2026`),
    );
    assert.equal(response?.status, 200);
    const body = await response?.json();
    assert.deepEqual([body.id, body.facts.id], [MINTED_STEWART, MINTED_STEWART]);
    assert.deepEqual(body, byMinted);
  }
  assert.equal(byMinted.regularSeason.games, 42);
});
