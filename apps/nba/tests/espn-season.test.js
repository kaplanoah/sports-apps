import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { readEspnStandings } from "../../../shared/worker/espn-adapter.js";
import { findTeamCodeByEspnId } from "../page/js/teams.js";
import {
  nameMonthRequest,
  nameStandingsRequest,
  readNbaGames,
} from "../worker/src/adapters/espn-season.js";

/** @param {string} name */
const readFixture = (name) =>
  JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), "utf8"));

// ESPN's 2025-26 season, recorded after the Finals: preseason, the NBA Cup, the All-Star break,
// the play-in, and every playoff round, with the final standings.
const SEASON = readFixture("2026-12-16-espn-season");
// The busiest month of the 2026-27 season, recorded as it began.
const DECEMBER = readFixture("2026-12-16-espn-december");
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

test("only a playoff game keeps the series wins ESPN hangs on every game two teams play", () => {
  const events = MONTHS.flatMap((month) => month.events);
  const games = readGamesById(MONTHS);
  const earlier = events.filter((event) => event.season.type !== 3 && event.competitions[0].series);
  assert.ok(earlier.length);
  for (const event of earlier) {
    const game = games.get(event.id);
    assert.deepEqual([game?.home.seriesWins, game?.away.seriesWins], [null, null]);
  }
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

test("a month's request asks for more games than the busiest month holds", () => {
  const limit = Number(new URL(nameMonthRequest("202612")).searchParams.get("limit"));
  assert.ok(DECEMBER.months["202612"].events.length < limit);
});

test("ESPN's standings read every team once, fifteen to each conference", () => {
  const { rows, rejected } = readEspnStandings(SEASON.standings, findTeamCodeByEspnId);
  assert.equal(rejected, 0);
  const teams = rows.map((row) => row.team);
  assert.ok(teams.every(Boolean));
  assert.equal(new Set(teams).size, 30);
  for (const conference of ["Eastern Conference", "Western Conference"])
    assert.equal(rows.filter((row) => row.group === conference).length, 15);
});

test("an NBA season is asked of ESPN by the year it ends", () => {
  const season = new URL(nameStandingsRequest(SEASON.season)).searchParams.get("season");
  assert.equal(Number(season), SEASON.season + 1);
});
