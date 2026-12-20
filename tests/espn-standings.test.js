import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { findTeamCodeByEspnId } from "../apps/wnba/page/js/teams.js";
import {
  nameEspnStandingsRequest,
  readEspnStandings,
  trimEspnStandings,
} from "../shared/worker/espn-standings.js";

const SEASON = JSON.parse(
  readFileSync(
    new URL("../apps/wnba/tests/fixtures/2026-12-20-espn-season.json", import.meta.url),
    "utf8",
  ),
);

test("ESPN's standings read one row for each team, under its conference or league-wide", () => {
  const league = readEspnStandings(SEASON.standings.league, findTeamCodeByEspnId);
  const conferences = readEspnStandings(SEASON.standings.conferences, findTeamCodeByEspnId);
  assert.deepEqual([league.rejected, conferences.rejected], [0, 0]);
  assert.equal(league.rows.length, 15);
  assert.deepEqual(
    conferences.rows.map((row) => row.team).sort(),
    league.rows.map((row) => row.team).sort(),
  );
  assert.deepEqual(new Set(league.rows.map((row) => row.group)), new Set([null]));
  assert.deepEqual(conferences.rows.filter((row) => row.group === "Eastern Conference").length, 7);
  assert.deepEqual(league.rows[0], {
    team: "MIN",
    group: null,
    seed: 1,
    wins: 33,
    losses: 11,
    gamesBack: 0,
    clincher: "*",
    streak: "W 1",
    lastTen: "6-4",
    pointsFor: 90.8,
    pointsAgainst: 83.7,
    pointDifferential: 316,
    home: "15-7",
    road: "18-4",
  });
});

test("a standings row for a team the league doesn't know is counted and left out", () => {
  const answer = structuredClone(SEASON.standings.league);
  answer.standings.entries[0].team.id = "999";
  const { rows, rejected } = readEspnStandings(answer, findTeamCodeByEspnId);
  assert.equal(rejected, 1);
  assert.equal(rows.length, 14);
  assert.ok(!rows.some((row) => row.team === "MIN"));
});

test('a standings stat ESPN leaves blank, writes as "-", or gives no text for reads as none', () => {
  const answer = structuredClone(SEASON.standings.league);
  const [entry] = answer.standings.entries;
  const setStat = (/** @type {string} */ name, /** @type {unknown} */ displayValue) => {
    entry.stats.find((/** @type {any} */ stat) => stat.name === name).displayValue = displayValue;
  };
  setStat("clincher", "-");
  setStat("streak", " ");
  setStat("Home", undefined);
  setStat("avgPointsFor", null);
  setStat("avgPointsAgainst", " ");
  setStat("playoffSeed", "-");
  const team = findTeamCodeByEspnId(String(entry.team.id));
  const row = readEspnStandings(answer, findTeamCodeByEspnId).rows.find(
    (read) => read.team === team,
  );
  assert.ok(row);
  assert.deepEqual(
    [row.clincher, row.streak, row.home, row.pointsFor, row.pointsAgainst, row.seed],
    [null, null, null, null, null, null],
  );
  assert.equal(row.gamesBack, 0);
});

test("trimmed standings keep only what the reader reads, and read the same", () => {
  for (const answer of [SEASON.standings.league, SEASON.standings.conferences]) {
    const padded = structuredClone(answer);
    const [entry] = padded.standings?.entries ?? padded.children[0].standings.entries;
    entry.team.logo = "private-payload";
    entry.stats.push({ name: "divisionWinPercent", displayValue: "private-payload" });
    const trimmed = trimEspnStandings(padded);
    assert.deepEqual(trimmed, answer);
    assert.deepEqual(trimEspnStandings(trimmed), trimmed);
    assert.deepEqual(
      readEspnStandings(trimmed, findTeamCodeByEspnId),
      readEspnStandings(padded, findTeamCodeByEspnId),
    );
  }
});

test("trimmed standings keep the season each table is of", () => {
  const league = structuredClone(SEASON.standings.league);
  league.standings.season = 2026;
  const conferences = structuredClone(SEASON.standings.conferences);
  for (const child of conferences.children) child.standings.season = 2026;
  assert.equal(trimEspnStandings(league).standings.season, 2026);
  assert.deepEqual(
    trimEspnStandings(conferences).children.map((child) => child.standings.season),
    [2026, 2026],
  );
});

test("each league's standings have their own address, league-wide or by conference", () => {
  const site = "https://site.api.espn.com/apis/v2/sports/basketball/wnba/standings?season=2026";
  assert.equal(nameEspnStandingsRequest("basketball/wnba", 2026), site);
  assert.equal(
    nameEspnStandingsRequest("basketball/wnba", 2026, { isLeagueWide: true }),
    `${site}&level=1`,
  );
});
