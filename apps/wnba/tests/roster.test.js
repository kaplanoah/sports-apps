import test from "node:test";
import assert from "node:assert/strict";
import { CURRENT_SEASON_PATH } from "../../../shared/page/store-path.js";
import { readEspnPlayerStats } from "../../../shared/worker/espn-adapter.js";
import { createRosterServer } from "../worker/src/roster.js";
import { describeRoster, nameRosterKey } from "../worker/src/adapters/roster.js";
import { listOutPlayers, nameInjuriesRequest } from "../worker/src/injuries.js";
import {
  ESPN_ROSTERS,
  ESPN_TOTALS,
  KEPT_ROSTERS,
  listPlayerAnswers,
  readEspnTeamRoster,
} from "./player-fixtures.js";
import { assertErrorAnswer } from "../../../tests/error-answer.js";

const NOW = Date.parse(ESPN_ROSTERS.recordedAt);
const OUT_PLAYERS = listOutPlayers(listPlayerAnswers()[nameInjuriesRequest()]);
// Everyone who played in 2026, by ESPN's id for her.
const PLAYED = new Set(readEspnPlayerStats(ESPN_TOTALS.totals[2026]).players.map(({ id }) => id));
const STEWART = "2998928";

// The ID the ledger mints for Stewart once the store names its players by minted IDs.
const MINTED_STEWART = "p_3c81d9e04a7b";

/**
 * A team's 2026 roster as the store saves it from ESPN's, each player under the store's id for
 * her: ESPN's, but Stewart's minted ID.
 * @param {string} team
 * @param {{ debuts?: Map<string, number>, espnRoster?: any, kept?: any, onPlayerFailure?: (error: unknown, id: string | null) => void }} [reads]
 */
function readRoster(team, reads = {}) {
  const espnRoster = reads.espnRoster ?? readEspnTeamRoster(team);
  const ids = new Map(espnRoster.players.map((/** @type {any} */ { id }) => [id, id]));
  ids.set(STEWART, MINTED_STEWART);
  return describeRoster({
    team,
    season: 2026,
    espnRoster,
    ids,
    debuts: reads.debuts ?? new Map(),
    played: new Set([...PLAYED].map((id) => ids.get(id) ?? id)),
    outPlayers: OUT_PLAYERS[team] ?? [],
    now: NOW,
    kept: reads.kept ?? null,
    onPlayerFailure: reads.onPlayerFailure ?? (() => assert.fail("no player should fail")),
  });
}

/**
 * @param {{ players: any[] }} roster
 * @param {string} lastName
 */
const findPlayer = (roster, lastName) =>
  roster.players.find((player) => player.lastName === lastName);

test("a team's roster lists each player by the store's id, with her number, position, height, age, college and country, why she's out, and her first season, and the head coach", () => {
  const roster = readRoster("NYL", { debuts: new Map([[MINTED_STEWART, 2016]]) });

  assert.deepEqual([roster.team, roster.season, roster.coach], ["NYL", 2026, "James Wade"]);
  assert.equal(roster.players.length, 15);
  assert.deepEqual(findPlayer(roster, "Stewart"), {
    id: MINTED_STEWART,
    number: "30",
    firstName: "Breanna",
    lastName: "Stewart",
    position: "F",
    height: `6'4"`,
    age: 32,
    college: "UConn",
    country: "USA",
    out: null,
    debut: 2016,
  });
  assert.deepEqual(findPlayer(roster, "Sabally").out, {
    reason: "Concussion",
    isForSeason: true,
    sentence: null,
    updated: "2026-10-11T18:00:00.000Z",
  });
  assert.deepEqual(findPlayer(roster, "Balogun").out, {
    reason: "Not injury related",
    isForSeason: false,
    sentence: "Balogun (not with team) is out for Wednesday's game against the Dream.",
    updated: "2026-09-22T21:05:00.000Z",
  });
});

test("only the team's own players are out, matched by name to ESPN's report", () => {
  assert.deepEqual(
    readRoster("IND")
      .players.filter((player) => player.out)
      .map((player) => [player.lastName, player.out?.reason]),
    [["Harris", "Left leg"]],
  );
});

test("a player's age is hers on the day the roster is read, in any time zone", () => {
  const roster = readRoster("NYL");

  assert.equal(findPlayer(roster, "Stewart").age, 32);
  assert.equal(findPlayer(roster, "Ionescu").age, 29);
  assert.equal(findPlayer(roster, "Xu").age, 27);
  assert.equal(findPlayer(roster, "Scott").age, 24);
});

test("a player's first season is the one the store keeps, or this one for a rookie once she plays, and none for a veteran the store keeps none for, since ESPN's count of her seasons skips one she sat out", () => {
  const roster = readRoster("NYL");

  assert.equal(findPlayer(roster, "Stewart").debut, null);
  assert.equal(findPlayer(roster, "Ionescu").debut, null);
  assert.equal(findPlayer(roster, "Astier").debut, 2026);
  assert.equal(findPlayer(roster, "Balogun").debut, null);
  assert.deepEqual(
    [findPlayer(roster, "Fiebich").college, findPlayer(roster, "Fiebich").country],
    [null, "Germany"],
  );
});

test("a player ESPN gives neither a college nor a country keeps the one her saved entry gives, while one ESPN gives either takes ESPN's", () => {
  const astier = findPlayer(readRoster("NYL"), "Astier");
  assert.deepEqual([astier.college, astier.country], [null, null]);
  const saved = readRoster("NYL");
  for (const player of saved.players) Object.assign(player, { college: null, country: "France" });

  const roster = readRoster("NYL", { kept: saved });

  assert.deepEqual(
    [findPlayer(roster, "Astier").college, findPlayer(roster, "Astier").country],
    [null, "France"],
  );
  assert.deepEqual(
    [findPlayer(roster, "Stewart").college, findPlayer(roster, "Stewart").country],
    ["UConn", "USA"],
  );
  assert.deepEqual(
    [findPlayer(roster, "Fiebich").college, findPlayer(roster, "Fiebich").country],
    [null, "Germany"],
  );
});

test("a player whose facts don't read keeps her saved entry while her teammates take ESPN's, and fails the roster without one", () => {
  const saved = readRoster("NYL");
  const espnRoster = structuredClone(readEspnTeamRoster("NYL"));
  for (const player of espnRoster.players) player.jersey = "99";
  const stewart = espnRoster.players.find((/** @type {any} */ player) => player.id === STEWART);
  stewart.birthday = "2099-01-01";
  /** @type {(string | null)[]} */
  const failed = [];

  const roster = readRoster("NYL", {
    espnRoster,
    kept: saved,
    onPlayerFailure: (error, id) => failed.push(id),
  });

  assert.deepEqual(failed, [MINTED_STEWART]);
  assert.deepEqual(findPlayer(roster, "Stewart"), findPlayer(saved, "Stewart"));
  assert.equal(findPlayer(roster, "Ionescu").number, "99");
  /** @type {(string | null)[]} */
  const kept = [];
  assert.throws(() =>
    readRoster("NYL", { espnRoster, onPlayerFailure: (error, id) => kept.push(id) }),
  );
  assert.deepEqual(kept, []);
});

/**
 * Asks for a roster from a store that keeps `docs`.
 * @param {string} query
 * @param {Record<string, any>} docs
 */
async function askForRoster(query, docs) {
  const response = await createRosterServer().serveRoster(
    new URL(`https://wnba.test/roster?${query}`),
    async (key) => docs[key] ?? null,
  );
  return { status: response.status, body: await response.json() };
}

/** The store's current season, the Liberty's roster of it, and the one it kept of 2025. */
const describeStored = () => ({
  [CURRENT_SEASON_PATH]: { season: 2026 },
  [nameRosterKey(2026, "NYL")]: readRoster("NYL"),
  [nameRosterKey(2025, "NYL")]: KEPT_ROSTERS.rosters[2025].NYL,
});

test("a roster is the one the store keeps for the team and season, the current season's when none is asked for", async () => {
  const stored = describeStored();
  for (const query of ["team=NYL&season=2026", "team=NYL"])
    assert.deepEqual(await askForRoster(query, stored), {
      status: 200,
      body: stored[nameRosterKey(2026, "NYL")],
    });
  assert.deepEqual(await askForRoster("team=NYL&season=2025", stored), {
    status: 200,
    body: KEPT_ROSTERS.rosters[2025].NYL,
  });

  const nextSeason = { ...stored, [CURRENT_SEASON_PATH]: { season: 2027 } };
  nextSeason[nameRosterKey(2027, "NYL")] = KEPT_ROSTERS.rosters[2025].NYL;
  assert.deepEqual(await askForRoster("team=NYL", nextSeason), {
    status: 200,
    body: KEPT_ROSTERS.rosters[2025].NYL,
  });
});

test("a roster asked for no team or no real season, or one the store hasn't saved, says why", async () => {
  const stored = describeStored();
  for (const query of ["", "team=XYZ", "team=NYL&season=1990"])
    await assertErrorAnswer(await askForRoster(query, stored), 400, "invalid_argument");
  await assertErrorAnswer(await askForRoster("team=IND&season=2026", stored), 503, "not_ready");
  assert.equal((await askForRoster("team=IND&season=2025", stored)).status, 409);
});
