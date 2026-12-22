import test from "node:test";
import assert from "node:assert/strict";
import { readEspnPlayerStats, readEspnRoster } from "../../../shared/worker/espn-adapter.js";
import { describeRoster } from "../worker/src/adapters/roster.js";
import {
  describeGameLogs,
  describePlayerNumbers,
  describeRanks,
  describeRegularSeason,
  describeTotals,
} from "../worker/src/adapters/player.js";
import { readPerGame } from "../worker/src/season-averages.js";
import { ESPN_ROSTERS, ESPN_TOTALS, describeStoredFinal } from "./player-fixtures.js";

const NOW = Date.parse(ESPN_ROSTERS.recordedAt);
const OPTIONAL_COLUMNS = ["STL", "BLK", "TOV", "FGM", "FGA", "FG3M", "FG3A", "FTM", "FTA"];

/** @param {unknown} error */
const rethrow = (error) => {
  throw error;
};

/**
 * A team's roster read as the store reads it, each player under her ESPN id.
 * @param {string} team
 * @param {any} answer ESPN's roster
 * @param {Partial<Parameters<typeof describeRoster>[0]>} [changes]
 */
function readRoster(team, answer, changes = {}) {
  const espnRoster = readEspnRoster(answer);
  return describeRoster({
    team,
    season: 2026,
    espnRoster,
    ids: new Map(espnRoster.players.map((player) => [player.id, player.id])),
    debuts: new Map(),
    played: new Set(),
    outPlayers: [],
    now: NOW,
    kept: null,
    onPlayerFailure: rethrow,
    ...changes,
  });
}

/** @param {string} team */
const copyRoster = (team) => structuredClone(ESPN_ROSTERS.rosters[`${team}:2026`]);

const copyTotals = () => structuredClone(ESPN_TOTALS.totals[2026]);

/**
 * Sets one of the first player's values in a copy of ESPN's statistics.
 * @param {any} answer
 * @param {string} category
 * @param {string} name
 * @param {unknown} value
 */
function setStat(answer, category, name, value) {
  const place = answer.categories.find((each) => each.name === category).names.indexOf(name);
  answer.athletes[0].categories.find((each) => each.name === category).values[place] = value;
}

/** Every 2026 player's totals as the store keeps them. */
const listTotals = () => readEspnPlayerStats(copyTotals()).players.map(describeTotals);

test("every recorded ESPN roster validates, and malformed identities and nested facts fail", () => {
  let players = 0;
  for (const [key, answer] of Object.entries(ESPN_ROSTERS.rosters)) {
    const team = key.split(":")[0];
    const roster = readRoster(team, answer);
    assert.equal(roster.players.length, answer.athletes.length);
    players += roster.players.length;
  }
  assert.ok(players > 150);

  for (const [field, value] of /** @type {[string, unknown][]} */ ([
    ["id", "invalid"],
    ["firstName", ""],
    ["height", -70],
    ["dateOfBirth", "someday"],
    ["experience", { years: -1 }],
  ])) {
    const answer = copyRoster("NYL");
    answer.athletes[0][field] = value;
    assert.throws(() => readRoster("NYL", answer), /Invalid sports data/, field);
  }
  assert.throws(() => readRoster("NYL", {}), /Invalid sports data/);
  assert.throws(
    () => readRoster("NYL", copyRoster("NYL"), { ids: new Map([["2998928", "invalid"]]) }),
    /Invalid sports data/,
  );
  assert.throws(
    () => readRoster("NYL", copyRoster("NYL"), { season: Infinity }),
    /Invalid sports data/,
  );
  const empty = { ...copyRoster("NYL"), athletes: [] };
  assert.deepEqual(readRoster("NYL", empty).players, []);
});

test("recorded ESPN statistics reject malformed counts and identities", () => {
  assert.ok(listTotals().length > 200);
  for (const [category, name, value] of /** @type {[string, string, unknown][]} */ ([
    ["general", "gamesPlayed", -1],
    ["offensive", "points", Infinity],
    ["offensive", "avgFieldGoalsMade", 99],
    ["defensive", "avgSteals", "many"],
  ])) {
    const answer = copyTotals();
    setStat(answer, category, name, value);
    assert.throws(() => readEspnPlayerStats(answer), /Invalid sports data/, name);
  }
  const unnamed = copyTotals();
  delete unnamed.athletes[0].athlete.id;
  assert.throws(() => readEspnPlayerStats(unnamed), /Invalid sports data/);
  const unlisted = copyTotals();
  unlisted.categories = unlisted.categories.filter((each) => each.name !== "defensive");
  assert.throws(() => readEspnPlayerStats(unlisted), /Invalid sports data/);
  assert.throws(() => readEspnPlayerStats({}), /Invalid sports data/);
});

test("a malformed player fails the statistics before the rule for ranks can leave her out", () => {
  assert.ok(describeRanks(listTotals(), 44).values.points.length);
  const answer = copyTotals();
  const benched = answer.athletes.findIndex((entry) => entry.categories[0].values[0] < 5);
  answer.athletes.unshift(...answer.athletes.splice(benched, 1));
  setStat(answer, "offensive", "avgFieldGoalsMade", -1);
  assert.throws(() => readEspnPlayerStats(answer), /Invalid sports data/);
  const none = describeRanks([], 0);
  assert.equal(none.seasonGames, 0);
  assert.ok(Object.values(none.values).every((values) => values.length === 0));
});

test("a player ESPN's statistics give no first or last name takes them from her one name, so her numbers save", () => {
  const answer = copyTotals();
  Object.assign(answer.athletes[0].athlete, { firstName: "", displayName: "  Breanna  Stewart " });
  delete answer.athletes[0].athlete.lastName;
  const [player] = readEspnPlayerStats(answer).players;
  assert.deepEqual([player.firstName, player.lastName], ["Breanna", "Stewart"]);
  const numbers = describePlayerNumbers({
    name: { firstName: player.firstName, lastName: player.lastName },
    totals: describeTotals(player),
    log: null,
  });
  assert.deepEqual(numbers.name, { firstName: "Breanna", lastName: "Stewart" });

  const nameless = copyTotals();
  Object.assign(nameless.athletes[0].athlete, { firstName: " ", lastName: "", displayName: " " });
  assert.throws(() => readEspnPlayerStats(nameless), /Invalid sports data/);
});

test("WNBA records allow mononyms and totals kept without optional columns", () => {
  const answer = copyTotals();
  Object.assign(answer.athletes[0].athlete, { firstName: "Mononym", displayName: "Mononym" });
  delete answer.athletes[0].athlete.lastName;
  const [player] = readEspnPlayerStats(answer).players;
  assert.deepEqual([player.firstName, player.lastName], ["Mononym", ""]);
  const numbers = describePlayerNumbers({
    name: { firstName: player.firstName, lastName: player.lastName },
    totals: describeTotals(player),
    log: null,
  });
  assert.deepEqual(numbers.name, { firstName: "Mononym", lastName: "" });

  const kept = {
    ...numbers.totals,
    ...Object.fromEntries(OPTIONAL_COLUMNS.map((key) => [key, null])),
  };
  const totals = describePlayerNumbers({ name: numbers.name, totals: kept, log: null }).totals;
  for (const key of OPTIONAL_COLUMNS) assert.equal(totals[key], null);
  assert.equal(readPerGame("STL")({ GP: totals.GP, STL: totals.STL }), null);
  assert.equal(readPerGame("BLK")({ GP: totals.GP, BLK: totals.BLK }), null);
  const regular = describeRegularSeason(totals, describeRanks(listTotals(), 44));
  assert.equal(
    regular?.stats.some((stat) => ["steals", "blocks", "turnovers"].includes(stat.key)),
    false,
  );
});

test("game logs leave out a malformed box score and reject a malformed line", () => {
  const { game, boxScore } = describeStoredFinal({
    id: "1022600101",
    start: "2026-06-10T23:30:00Z",
    away: { team: "NYL", score: 80, players: [{ id: "2998928", points: 25 }] },
    home: { team: "IND", score: 77 },
  });
  const whole = describeGameLogs([game], new Map([[game.id, boxScore]]));
  assert.equal(whole.isWhole, true);
  assert.equal(whole.logs.get("2998928")?.regularGames[0].points, 25);

  const garbled = structuredClone(boxScore);
  garbled.away.players[0].rebounds = -1;
  const partial = describeGameLogs([game], new Map([[game.id, garbled]]));
  assert.equal(partial.isWhole, false);
  assert.equal(partial.logs.size, 0);

  const log = structuredClone(/** @type {any} */ (whole.logs.get("2998928")));
  log.regularGames[0].points = 2.5;
  const totals = listTotals()[0];
  assert.throws(
    () => describePlayerNumbers({ name: log.name, totals, log }),
    /Invalid sports data/,
  );
});
