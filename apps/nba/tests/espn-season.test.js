import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  nameMonthRequest,
  nameStandingsRequest,
  readNbaGames,
  readStandings,
} from "../worker/src/adapters/espn-season.js";
import { findTeamCodeByEspnId } from "../page/js/teams.js";

/** @param {string} name */
const readFixture = (name) =>
  JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), "utf8"));

// ESPN's 2025-26 season, each month from October to June, recorded after the Finals: preseason, the
// NBA Cup, the All-Star break, the play-in, and every playoff round, with the final standings.
const SEASON = readFixture("2026-12-16-espn-season");
const MONTHS = Object.values(SEASON.months);
const FINALS_OPENER = "401859963";

/** @param {any[]} answers */
const readGamesById = (answers) =>
  new Map(readNbaGames(answers).records.map((game) => [game.id, game]));

/** @param {any} answer @param {string} id */
const findEvent = (answer, id) => answer.events.find((/** @type {any} */ event) => event.id === id);

test("ESPN's NBA season reads every game, each in its phase", () => {
  const { records, rejected } = readNbaGames(MONTHS);
  assert.equal(rejected, 0);
  assert.equal(records.length, MONTHS.flatMap((month) => month.events).length);
  assert.deepEqual(
    new Set(records.map((game) => game.phase)),
    new Set(["preseason", "regular", "play-in", "playoffs"]),
  );
});

test("a playoff game reads its round, its number in the series, and each team's series wins", () => {
  assert.deepEqual(readGamesById(MONTHS).get(FINALS_OPENER), {
    id: FINALS_OPENER,
    start: "2026-06-04T00:30Z",
    isTimeSet: true,
    state: "final",
    status: "Final",
    period: 4,
    clock: null,
    home: { team: "SAS", score: 95, seriesWins: 0 },
    away: { team: "NYK", score: 105, seriesWins: 1 },
    arena: { name: "Frost Bank Center", city: "San Antonio", state: "TX" },
    isNeutral: false,
    phase: "playoffs",
    isCupFinal: false,
    isAllStar: false,
    round: 4,
    number: 1,
  });
  const playoffs = readNbaGames(MONTHS).records.filter((game) => game.phase === "playoffs");
  assert.deepEqual(new Set(playoffs.map((game) => game.round)), new Set([1, 2, 3, 4]));
  assert.ok(playoffs.every((game) => Number.isInteger(game.number) && game.number > 0));
});

test("a game outside the playoffs reads no round or game number", () => {
  const games = readNbaGames(MONTHS).records.filter((game) => game.phase !== "playoffs");
  assert.ok(games.every((game) => game.round === null && game.number === null));
});

test("the NBA Cup's final and the All-Star games read as such, and every other game after the preseason is between two NBA teams", () => {
  const { records } = readNbaGames(MONTHS);
  const [cupFinal, ...otherCupFinals] = records.filter((game) => game.isCupFinal);
  assert.deepEqual(otherCupFinals, []);
  assert.deepEqual(
    [cupFinal.phase, cupFinal.isNeutral, cupFinal.arena?.city],
    ["regular", true, "Las Vegas"],
  );
  const allStar = records.filter((game) => game.isAllStar);
  assert.ok(allStar.length);
  assert.ok(allStar.every((game) => game.home.team === null && game.away.team === null));
  const ordinary = records.filter((game) => game.phase !== "preseason" && !game.isAllStar);
  assert.ok(ordinary.every((game) => game.home.team !== null && game.away.team !== null));
});

test("a game in a part of the season the app doesn't know is counted and left out", () => {
  const month = structuredClone(SEASON.months["202606"]);
  findEvent(month, FINALS_OPENER).season.type = 4;
  const { records, rejected } = readNbaGames([month]);
  assert.equal(rejected, 1);
  assert.equal(records.length, month.events.length - 1);
});

test("a month's request asks for more games than any month of the season holds", () => {
  const limit = Number(new URL(nameMonthRequest("202603")).searchParams.get("limit"));
  assert.ok(MONTHS.every((month) => month.events.length < limit));
});

test("ESPN's NBA standings place each team in its conference, East then West, by its place", () => {
  const { standings, rejected } = readStandings(SEASON.standings, undefined);
  assert.equal(rejected, 0);
  assert.equal(standings?.length, 30);
  assert.deepEqual(
    standings.map((row) => [row.conference, row.conferencePlace]),
    ["East", "West"].flatMap((conference) =>
      Array.from({ length: 15 }, (_, index) => [conference, index + 1]),
    ),
  );
  assert.equal(new Set(standings.map((row) => row.team)).size, 30);
  assert.ok(standings.every((row) => !("place" in row) && !("gamesBack" in row)));
  assert.deepEqual(standings[0], {
    team: "DET",
    conference: "East",
    wins: 60,
    losses: 22,
    conferencePlace: 1,
    conferenceGamesBack: 0,
    clinch: "z",
    streak: "W 3",
    lastTen: "8-2",
    pointsFor: 117.8,
    pointsAgainst: 109.6,
    margin: 8.2,
    home: "31-9",
    road: "28-13",
  });
});

test("ESPN's NBA standings keep ESPN's letter for how each team clinched", () => {
  const { standings } = readStandings(SEASON.standings, undefined);
  assert.deepEqual(
    new Set(standings?.map((row) => row.clinch)),
    new Set(["*", "z", "y", "x", "xp", "pb", "e"]),
  );
});

test("ESPN's NBA standings stand in only once they count more games played than saved", () => {
  const { standings } = readStandings(SEASON.standings, undefined);
  assert.ok(standings);
  assert.equal(readStandings(SEASON.standings, standings).standings, null);
  const [leader, ...rest] = standings;
  const behind = [{ ...leader, wins: leader.wins - 1 }, ...rest];
  assert.deepEqual(readStandings(SEASON.standings, behind).standings, standings);
});

test("ESPN's NBA standings stand in only while they list every team once, each with its place", () => {
  const [leader, ...rest] = /** @type {any[]} */ (
    readStandings(SEASON.standings, undefined).standings
  );
  const behind = [{ ...leader, wins: leader.wins - 1 }, ...rest];
  const [east, west] = SEASON.standings.conferences.children;
  const changeEast = (/** @type {(entries: any[]) => any[]} */ change) => ({
    conferences: {
      children: [
        { ...east, standings: { entries: change(structuredClone(east.standings.entries)) } },
        west,
      ],
    },
  });
  const listedTwice = changeEast((entries) => [...entries, west.standings.entries[0]]);
  const unplaced = changeEast(([entry, ...entries]) => {
    entry.stats.find((/** @type {any} */ stat) => stat.name === "playoffSeed").displayValue = "-";
    return [entry, ...entries];
  });
  for (const answers of [listedTwice, unplaced])
    assert.equal(readStandings(answers, behind).standings, null);
  const missing = changeEast((entries) => entries.slice(0, -1));
  const missingTeam = findTeamCodeByEspnId(String(east.standings.entries.at(-1).team.id));
  for (const saved of [undefined, behind.filter((row) => row.team !== missingTeam)])
    assert.equal(readStandings(missing, saved).standings, null);
  assert.equal(
    readStandings(SEASON.standings, [...behind, { ...leader, team: "SEA" }]).standings,
    null,
  );
  assert.equal(readStandings(null, behind).standings, null);
});

test("an NBA season is asked of ESPN by the year it ends", () => {
  const season = new URL(nameStandingsRequest(SEASON.season)).searchParams.get("season");
  assert.equal(Number(season), SEASON.season + 1);
});
