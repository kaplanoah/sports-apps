import test from "node:test";
import assert from "node:assert/strict";
import { readEspnRoster } from "../../../shared/worker/espn-adapter.js";
import {
  fetchEspnPlayerStats,
  fetchEspnRoster,
  nameEspnRosterRequest,
  nameEspnStatsRequest,
} from "../worker/src/adapters/espn-roster.js";
import { ESPN_ROSTERS, ESPN_TOTALS } from "./player-fixtures.js";

/**
 * A fetch that answers each address from `answers`, and the addresses it was asked for.
 * @param {Record<string, any>} answers
 */
function createFetch(answers) {
  /** @type {string[]} */
  const asked = [];
  /** @param {string} url */
  const fetchImpl = async (url) => {
    asked.push(url);
    return Object.hasOwn(answers, url)
      ? Response.json(answers[url])
      : new Response("Not found", { status: 404 });
  };
  return { asked, fetchImpl };
}

/** @param {string} name */
const findNewYorker = (name) =>
  readEspnRoster(ESPN_ROSTERS.rosters["NYL:2026"]).players.find(
    (player) => player.displayName === name,
  );

test("ESPN's roster reads its season, coach, and each player's facts as ESPN has them", async () => {
  const { asked, fetchImpl } = createFetch({
    [nameEspnRosterRequest("NYL", 2026)]: ESPN_ROSTERS.rosters["NYL:2026"],
  });
  const roster = await fetchEspnRoster(fetchImpl, "NYL", 2026);
  assert.deepEqual(asked, [nameEspnRosterRequest("NYL", 2026)]);
  assert.equal(roster.season, 2026);
  assert.equal(roster.coach, "James Wade");
  assert.equal(roster.players.length, 15);
  assert.deepEqual(findNewYorker("Breanna Stewart"), {
    id: "2998928",
    firstName: "Breanna",
    lastName: "Stewart",
    displayName: "Breanna Stewart",
    jersey: "30",
    position: "F",
    inches: 76,
    birthday: "1994-08-27",
    college: "UConn",
    country: "USA",
    seasonsPlayed: 10,
  });
  assert.equal(findNewYorker("Raquel Carrera")?.country, "Spain");
  assert.deepEqual(
    [findNewYorker("Pauline Astier")?.college, findNewYorker("Pauline Astier")?.country],
    [null, null],
  );
});

test("ESPN's roster of a team that lists no one reads as a roster of no one", () => {
  assert.deepEqual(readEspnRoster(ESPN_ROSTERS.rosters["CON:2026"]).players, []);
});

test("every player's season comes from each page ESPN's statistics take", async () => {
  const answer = ESPN_TOTALS.totals[2026];
  const half = Math.ceil(answer.athletes.length / 2);
  const pages = [answer.athletes.slice(0, half), answer.athletes.slice(half)].map((athletes) => ({
    ...answer,
    pagination: { ...answer.pagination, pages: 2 },
    athletes,
  }));
  const { asked, fetchImpl } = createFetch({
    [nameEspnStatsRequest(2026, 1)]: pages[0],
    [nameEspnStatsRequest(2026, 2)]: pages[1],
  });
  const stats = await fetchEspnPlayerStats(fetchImpl, 2026);
  assert.deepEqual(asked, [nameEspnStatsRequest(2026, 1), nameEspnStatsRequest(2026, 2)]);
  assert.equal(stats.season, 2026);
  assert.equal(stats.players.length, answer.athletes.length);
  assert.equal(new Set(stats.players.map((player) => player.id)).size, answer.athletes.length);

  const onePage = createFetch({ [nameEspnStatsRequest(2025, 1)]: ESPN_TOTALS.totals[2025] });
  const past = await fetchEspnPlayerStats(onePage.fetchImpl, 2025);
  assert.deepEqual(onePage.asked, [nameEspnStatsRequest(2025, 1)]);
  assert.equal(past.players.length, ESPN_TOTALS.totals[2025].athletes.length);

  const missing = createFetch({ [nameEspnStatsRequest(2026, 1)]: pages[0] });
  await assert.rejects(fetchEspnPlayerStats(missing.fetchImpl, 2026));
});

test("ESPN's statistics claiming more pages than a season's players fill read as no answer, asking no more", async () => {
  const answer = ESPN_TOTALS.totals[2026];
  const { asked, fetchImpl } = createFetch({
    [nameEspnStatsRequest(2026, 1)]: { ...answer, pagination: { ...answer.pagination, pages: 5 } },
  });
  await assert.rejects(fetchEspnPlayerStats(fetchImpl, 2026), /more pages/);
  assert.deepEqual(asked, [nameEspnStatsRequest(2026, 1)]);
});

test("ESPN's statistics for a season other than the one asked read as no answer", async () => {
  const { fetchImpl } = createFetch({ [nameEspnStatsRequest(2024, 1)]: ESPN_TOTALS.totals[2025] });
  await assert.rejects(fetchEspnPlayerStats(fetchImpl, 2024), /another season/);
});

test("a player's season reads her counts from ESPN's averages over her games", async () => {
  const { fetchImpl } = createFetch({ [nameEspnStatsRequest(2026, 1)]: ESPN_TOTALS.totals[2026] });
  const stats = await fetchEspnPlayerStats(fetchImpl, 2026);
  const stewart = stats.players.find((player) => player.id === "2998928");
  assert.equal(stewart?.games, 42);
  assert.equal(stewart?.team, "9");
  const entry = ESPN_TOTALS.totals[2026].athletes.find(
    (/** @type {any} */ each) => each.athlete.id === "2998928",
  );
  const offensive = entry.categories.find((/** @type {any} */ each) => each.name === "offensive");
  assert.equal(stewart?.points, offensive.values[0]);
  assert.equal(stewart?.assists, Math.round(offensive.values[11] * 42));
  assert.equal(stewart?.turnovers, Math.round(offensive.values[12] * 42));
});
