import { LEAGUE_RECORD_IDS, nameIdentityModeKey } from "../../../shared/worker/identity.js";
import { CURRENT_SEASON_PATH, isMintedId } from "../../../shared/page/store-path.js";
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createPlayerServer } from "../worker/src/player.js";
import {
  describeRanks,
  describeRegularSeason,
  nameGameLogRequest,
  nameTeamGameLogRequest,
  nameTotalsRequest,
} from "../worker/src/adapters/player.js";
import { nameInjuriesRequest } from "../worker/src/injuries.js";
import { createRosterServer } from "../worker/src/roster.js";
import { nameLeagueRosterRequest, namePlayerListRequest } from "../worker/src/adapters/roster.js";
import { readTable } from "../worker/src/wnba.js";
import { addTurnovers } from "./player-fixtures.js";
import { assertErrorAnswer } from "../../../tests/error-answer.js";
import { createIdentityDocuments } from "../../../shared/worker/identity-documents.js";
import { identityPolicy } from "../worker/src/identity-policy.js";
import { createReadDetail } from "../worker/src/detail-reads.js";
import { createDurableObjectContext } from "../../../tests/durable-object-context.js";
import { createJobStorage } from "../../../tests/job-context.js";

// Every player's totals, every team's games, and the game logs of a few players, as the league
// answered the morning after the Liberty's last game, beside the rosters recorded that morning.
const PLAYERS = JSON.parse(
  readFileSync(`${import.meta.dirname}/fixtures/2026-10-06-players.json`, "utf8"),
);
const ROSTERS = JSON.parse(
  readFileSync(`${import.meta.dirname}/fixtures/2026-10-06-league-rosters.json`, "utf8"),
);
const INJURIES = JSON.parse(
  readFileSync(`${import.meta.dirname}/fixtures/2026-10-11-espn-injuries.json`, "utf8"),
);
const NOW = Date.parse(ROSTERS.recordedAt);
const STEWART = "1627668";
const SABALLY = "1630149";
const FIEBICH = "1630142";
const BALOGUN = "1641663";
const IONESCU = "1629477";
// Where Stewart's stand-in turnovers rank from the fewest among the 125 ranked players.
const TURNOVERS_RANK = 100;

// The current season's feeds carry turnovers, and the past season's are as the fixture recorded
// them, without.
const CURRENT = 2026;
/**
 * @param {number} season
 * @param {any} answer
 */
const withSeasonColumns = (season, answer) => (season === CURRENT ? addTurnovers(answer) : answer);

function listAnswers() {
  /** @type {Record<string, any>} */
  const answers = {};
  for (const [season, totals] of Object.entries(PLAYERS.totals))
    answers[nameTotalsRequest(Number(season))] = withSeasonColumns(Number(season), totals);
  for (const [key, games] of Object.entries(PLAYERS.teamGames)) {
    const [season, seasonType] = key.split(":");
    answers[nameTeamGameLogRequest(Number(season), seasonType)] = games;
  }
  for (const [key, games] of Object.entries(PLAYERS.gameLogs)) {
    const [id, season, seasonType] = key.split(":");
    answers[nameGameLogRequest(Number(season), seasonType, id)] = withSeasonColumns(
      Number(season),
      games,
    );
  }
  for (const [key, roster] of Object.entries(ROSTERS.rosters)) {
    const [team, season] = key.split(":");
    answers[nameLeagueRosterRequest(team, Number(season))] = roster;
    answers[namePlayerListRequest(Number(season))] = ROSTERS.playerList;
  }
  answers[nameInjuriesRequest()] = INJURIES.report;
  return answers;
}

/**
 * Answers the league's feeds from `answers`, recording each URL read.
 * @param {Record<string, any>} answers
 */
function createLeague(answers) {
  /** @type {string[]} */
  const reads = [];
  /** @param {string} url */
  const fetchImpl = async (url) => {
    reads.push(url);
    return url in answers
      ? new Response(JSON.stringify(answers[url]))
      : new Response("Not found", { status: 404 });
  };
  return { reads, fetchImpl };
}

/**
 * Asks a store that keeps no player documents, and counts the sheets it reads from the league.
 * @param {Record<string, any>} answers
 * @param {string} query
 * @param {{ recordIds?: import("../../../shared/worker/identity.js").RecordIds, currentSeason?: number }} [store]
 *   how the store names players, and the season it has as current
 */
async function askForPlayer(answers, query, { recordIds = LEAGUE_RECORD_IDS, currentSeason } = {}) {
  const { reads, fetchImpl } = createLeague(answers);
  const now = () => NOW;
  const rosters = createRosterServer({ recordIds, fetchImpl, now });
  let leagueReads = 0;
  const response = await createPlayerServer({
    recordIds,
    loadRoster: rosters.loadRoster,
    fetchImpl,
    now,
  }).servePlayer(
    new URL(`https://wnba.test/player?${query}`),
    async (key) =>
      key === CURRENT_SEASON_PATH && currentSeason ? { season: currentSeason } : null,
    async () => {
      leagueReads += 1;
    },
  );
  return { status: response.status, body: await response.json(), reads, leagueReads };
}

/**
 * Each ranked stat as its key, her rank, and how many are ranked.
 * @param {any} regularSeason
 */
const listRanks = (regularSeason) =>
  regularSeason.stats.map((/** @type {any} */ stat) => [stat.key, stat.rank, stat.count]);

test("a player's sheet has her facts from her roster, her last game with its score, and her points in each playoff game", async () => {
  const { status, body } = await askForPlayer(listAnswers(), `id=${STEWART}&team=NYL&season=2026`);

  assert.equal(status, 200);
  assert.deepEqual([body.firstName, body.lastName], ["Breanna", "Stewart"]);
  assert.deepEqual(
    [body.facts.number, body.facts.college, body.facts.age],
    ["30", "Connecticut", 32],
  );
  assert.deepEqual(body.lastGame, {
    gameId: "1042600201",
    day: "2026-10-04",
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
  assert.deepEqual(body.playoffPoints, { 1042600101: 34, 1042600102: 21, 1042600201: 19 });
});

test("her regular season has her averages and her rank in each stat among the players who meet the WNBA's rule for its leaders, with each of their numbers from the lowest", async () => {
  const { body } = await askForPlayer(listAnswers(), `id=${STEWART}&team=NYL&season=2026`);
  const season = body.regularSeason;

  assert.deepEqual([season.games, season.gamesNeeded], [42, 31]);
  assert.equal(season.averages.points.toFixed(1), "20.8");
  assert.deepEqual(listRanks(season), [
    ["points", 7, 125],
    ["rebounds", 10, 125],
    ["assists", 26, 125],
    ["steals", 18, 125],
    ["blocks", 9, 125],
    ["turnovers", TURNOVERS_RANK, 125],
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
  const { body } = await askForPlayer(listAnswers(), `id=${STEWART}&team=NYL&season=2026`);
  const turnovers = body.regularSeason.stats.find(
    (/** @type {any} */ stat) => stat.key === "turnovers",
  );

  assert.equal(turnovers.value.toFixed(2), "2.29");
  const fewer = turnovers.values.filter(
    (/** @type {number} */ each) => each < turnovers.value - 0.001,
  );
  assert.equal(turnovers.rank, 1 + fewer.length);
});

test("a season saved before the store kept turnovers shows none, and its other stats as before", async () => {
  const { body } = await askForPlayer(listAnswers(), `id=${IONESCU}&team=NYL&season=2025`);

  assert.equal(body.lastGame.turnovers, undefined);
  assert.ok(body.regularSeason.stats.every((/** @type {any} */ stat) => stat.key !== "turnovers"));
  assert.equal(body.regularSeason.stats.length, 8);
});

test("a player short of the rule's games has no rank, but where she made enough shots for a percentage", async () => {
  const { body } = await askForPlayer(listAnswers(), `id=${FIEBICH}&team=NYL&season=2026`);

  assert.equal(body.regularSeason.games, 21);
  assert.deepEqual(
    listRanks(body.regularSeason).filter(([, rank]) => rank !== null),
    [["threeShare", 7, 76]],
  );
});

test("each stat says how far she is toward the rule for it: the games or the season's total, whichever is nearer, or for a percentage the shots made", async () => {
  const { body } = await askForPlayer(listAnswers(), `id=${FIEBICH}&team=NYL&season=2026`);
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

  const fiebich = readTable(PLAYERS.totals[2026], "LeagueDashPlayerStats").find(
    (row) => String(row.PLAYER_ID) === FIEBICH,
  );
  const ranks = describeRanks(PLAYERS.totals[2026], PLAYERS.teamGames["2026:Regular Season"]);
  const scorer = describeRegularSeason({ ...fiebich, GP: 10, PTS: 400 }, ranks);
  assert.equal(scorer?.stats.find((stat) => stat.key === "points")?.progress, 0.76);
});

test("part way through a season the rule asks for its share of the games the most played team has played", () => {
  const teamGames = structuredClone(PLAYERS.teamGames["2026:Regular Season"]);
  const table = teamGames.resultSets[0];
  const dateColumn = table.headers.indexOf("GAME_DATE");
  table.rowSet = table.rowSet.filter((/** @type {any[]} */ row) => row[dateColumn] < "2026-07-01");
  const stewart = readTable(PLAYERS.totals[2026], "LeagueDashPlayerStats").find(
    (row) => String(row.PLAYER_ID) === STEWART,
  );
  const before = describeRegularSeason(
    stewart,
    describeRanks(PLAYERS.totals[2026], PLAYERS.teamGames["2026:Regular Season"]),
  );
  const midway = describeRegularSeason(stewart, describeRanks(PLAYERS.totals[2026], teamGames));

  assert.ok(midway && before);
  assert.ok(midway.gamesNeeded < before.gamesNeeded);
  assert.ok(midway.stats[0].count > before.stats[0].count);
});

test("a player whose team made the playoffs without her has her last regular season game", async () => {
  const { body } = await askForPlayer(listAnswers(), `id=${SABALLY}&team=NYL&season=2026`);

  assert.deepEqual(
    [
      body.lastGame.day,
      body.lastGame.isPlayoffs,
      body.lastGame.teamScore,
      body.lastGame.opponentScore,
    ],
    ["2026-06-23", false, 87, 76],
  );
  assert.deepEqual(body.playoffPoints, {});
});

test("a player who hasn't played has her facts and no games", async () => {
  const { status, body } = await askForPlayer(listAnswers(), `id=${BALOGUN}&team=NYL&season=2026`);

  assert.equal(status, 200);
  assert.deepEqual([body.lastName, body.facts.college], ["Balogun", "Duke"]);
  assert.deepEqual([body.lastGame, body.regularSeason], [null, null]);
});

test("a past season's sheet has that season's roster, games, and ranks", async () => {
  const { body } = await askForPlayer(listAnswers(), `id=${IONESCU}&team=NYL&season=2025`);

  assert.deepEqual([body.season, body.facts.age, body.lastGame.day], [2025, 27, "2025-09-19"]);
  assert.equal(body.regularSeason.games, 38);
});

test("a player asked for with no id, team, or real season, or one the league doesn't know or answer, says why", async () => {
  const answers = listAnswers();
  const { status, body } = await askForPlayer(answers, "id=..%2Fx&team=NYL");
  assert.deepEqual(
    { status, body },
    {
      status: 400,
      body: {
        error: {
          code: "invalid_argument",
          message: "id must name a player",
        },
      },
    },
  );
  for (const query of [
    `id=${STEWART}&team=XYZ`,
    `id=${STEWART}&team=NYL&season=1990`,
    "id=status&team=NYL",
  ])
    await assertErrorAnswer(await askForPlayer(answers, query), 400, "invalid_argument");
  const unknown = { ...answers };
  for (const seasonType of ["Regular Season", "Playoffs"])
    unknown[nameGameLogRequest(2026, seasonType, "1")] =
      PLAYERS.gameLogs[`${BALOGUN}:2026:Playoffs`];
  await assertErrorAnswer(
    await askForPlayer(unknown, "id=1&team=NYL&season=2026"),
    404,
    "not_found",
  );
  const failed = await askForPlayer({}, `id=${STEWART}&team=NYL&season=2026`);
  assert.match(
    await assertErrorAnswer(failed, 502, "upstream_error"),
    /^Couldn't read the WNBA: The WNBA answered 404/,
  );
});

test("a live player reader validates the saved latest game while leaving unused older stats alone", async () => {
  const answers = structuredClone(listAnswers());
  const regular = answers[nameGameLogRequest(2026, "Regular Season", STEWART)].resultSets[0];
  regular.rowSet[regular.rowSet.length - 1][regular.headers.indexOf("REB")] = -1;
  const query = `id=${STEWART}&team=NYL&season=2026`;
  assert.equal((await askForPlayer(answers, query)).status, 200);
  const playoffs = answers[nameGameLogRequest(2026, "Playoffs", STEWART)].resultSets[0];
  for (const row of playoffs.rowSet) row[playoffs.headers.indexOf("REB")] = -1;
  assert.equal((await askForPlayer(answers, query)).status, 502);
});

// The ID the ledger mints for Stewart once the store names its players by minted IDs.
const MINTED_STEWART = "p_3c81d9e04a7b";

/**
 * The ids a store naming its records by minted IDs reads by, its ledger naming Stewart by hers with
 * the vendor's ID kept as one more.
 * @param {string} vendor the vendor whose ID for her the ledger keeps
 */
async function mintStewart(vendor = "wnba") {
  const { ctx } = createDurableObjectContext();
  const identities = createIdentityDocuments(ctx.storage, identityPolicy);
  await identities.lookup.save([
    {
      type: "player",
      vendor,
      vendorId: STEWART,
      internalId: MINTED_STEWART,
      facts: { id: MINTED_STEWART, firstName: "Breanna", lastName: "Stewart", team: "NYL" },
      evidence: { method: "existing-id" },
    },
  ]);
  await ctx.storage.put(nameIdentityModeKey(identityPolicy.league), "internal");
  return { recordIds: identities.recordIds };
}

/**
 * Everything a player's sheet shows but the IDs it names her by.
 * @param {any} body
 */
const omitId = ({ id, facts, ...shown }) => ({ ...shown, facts: { ...facts, id: null } });

/**
 * A player's sheet with each game it names by the store's minted ID named by the league's, from
 * the ledger.
 * @param {any} body
 * @param {import("../../../shared/worker/identity.js").RecordIds} recordIds
 */
async function nameLeagueGames(body, recordIds) {
  const nameLeagueGame = async (/** @type {string} */ id) => {
    assert.ok(isMintedId("game", id), id);
    return recordIds.nameLeagueId("game", id);
  };
  const playoffPoints = await Promise.all(
    Object.entries(body.playoffPoints).map(async ([id, points]) => [
      await nameLeagueGame(id),
      points,
    ]),
  );
  return {
    ...body,
    lastGame: { ...body.lastGame, gameId: await nameLeagueGame(body.lastGame.gameId) },
    playoffPoints: Object.fromEntries(playoffPoints),
  };
}

test("a player asked by her minted ID reads the league by its own ID, with the same sheet", async () => {
  const { recordIds } = await mintStewart();
  const byLeague = await askForPlayer(listAnswers(), `id=${STEWART}&team=NYL&season=2026`);
  const byMinted = await askForPlayer(listAnswers(), `id=${MINTED_STEWART}&team=NYL&season=2026`, {
    recordIds,
  });

  assert.equal(byMinted.status, 200);
  assert.deepEqual([byMinted.body.id, byMinted.body.facts.id], [MINTED_STEWART, MINTED_STEWART]);
  assert.ok(byLeague.body.facts);
  assert.deepEqual(omitId(await nameLeagueGames(byMinted.body, recordIds)), omitId(byLeague.body));
  assert.ok(byMinted.reads.includes(nameGameLogRequest(2026, "Regular Season", STEWART)));
});

test("a player the league doesn't name never asks the league, nor counts as a read of it", async () => {
  const { recordIds } = await mintStewart("espn");
  for (const store of [{ recordIds }, {}]) {
    const { status, reads, leagueReads } = await askForPlayer(
      listAnswers(),
      `id=${MINTED_STEWART}&team=NYL&season=2026`,
      { ...store, currentSeason: 2026 },
    );
    assert.deepEqual({ status, reads, leagueReads }, { status: 404, reads: [], leagueReads: 0 });
  }
});

test("an old link's league ID opens the player under her minted ID", async () => {
  const { recordIds } = await mintStewart();
  const { reads, fetchImpl } = createLeague(listAnswers());
  const readDetail = createReadDetail(
    /** @type {any} */ ({
      docs: { read: async () => null, update: async () => {} },
      fetchImpl,
      now: () => NOW,
      storage: createJobStorage(),
      recordIds,
      countLeagueRead: async () => {},
    }),
  );

  const response = await readDetail(
    new URL(`https://app.example/player?id=${STEWART}&team=NYL&season=2026`),
  );
  const byLeague = await askForPlayer(listAnswers(), `id=${STEWART}&team=NYL&season=2026`);

  assert.equal(response.status, 200);
  const body = await response.json();
  assert.deepEqual([body.id, body.facts.id], [MINTED_STEWART, MINTED_STEWART]);
  assert.deepEqual(omitId(await nameLeagueGames(body, recordIds)), omitId(byLeague.body));
  assert.ok(reads.includes(nameGameLogRequest(2026, "Regular Season", STEWART)));
});
