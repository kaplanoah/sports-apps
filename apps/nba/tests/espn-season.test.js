import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  isSeasonStandings,
  listNbaGames,
  listSeasonMonths,
  nameDayRequest,
  nameMonthRequest,
  nameStandingsRequest,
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

/** @param {any[]} months @param {any[]} [days] */
const readGamesById = (months, days = []) =>
  new Map(listNbaGames(months, days).games.map((game) => [game.id, game]));

/** @param {any} answer @param {string} id */
const findEvent = (answer, id) => answer.events.find((/** @type {any} */ event) => event.id === id);

/** @param {any} event */
const isBetweenNbaTeams = (event) =>
  event.competitions[0].competitors.every(
    (/** @type {any} */ side) => findTeamCodeByEspnId(side.id) !== null,
  );

test("ESPN's NBA season lists every game between two NBA teams, each in its phase", () => {
  const { games, rejected } = listNbaGames(MONTHS, []);
  assert.equal(rejected, 0);
  assert.equal(
    games.length,
    MONTHS.flatMap((month) => month.events).filter(isBetweenNbaTeams).length,
  );
  assert.deepEqual(
    new Set(games.map((game) => game.phase)),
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
    round: 4,
    number: 1,
  });
  const playoffs = listNbaGames(MONTHS, []).games.filter((game) => game.phase === "playoffs");
  assert.deepEqual(new Set(playoffs.map((game) => game.round)), new Set([1, 2, 3, 4]));
  assert.ok(playoffs.every((game) => Number.isInteger(game.number) && game.number > 0));
});

test("a game outside the playoffs reads no round or game number", () => {
  const games = listNbaGames(MONTHS, []).games.filter((game) => game.phase !== "playoffs");
  assert.ok(games.every((game) => game.round === null && game.number === null));
});

test("the NBA Cup's final reads as such, and the All-Star games, between ESPN's own teams, are left out", () => {
  const { games } = listNbaGames(MONTHS, []);
  const [cupFinal, ...otherCupFinals] = games.filter((game) => game.isCupFinal);
  assert.deepEqual(otherCupFinals, []);
  assert.deepEqual(
    [cupFinal.phase, cupFinal.isNeutral, cupFinal.arena?.city],
    ["regular", true, "Las Vegas"],
  );
  const allStarIds = MONTHS.flatMap((month) => month.events)
    .filter((/** @type {any} */ event) => event.competitions[0].type?.abbreviation === "ALLSTAR")
    .map((/** @type {any} */ event) => event.id);
  assert.ok(allStarIds.length);
  assert.ok(games.every((game) => !allStarIds.includes(game.id)));
  const ordinary = MONTHS.flatMap((month) => month.events).filter(
    (/** @type {any} */ event) => event.season.type !== 1 && !allStarIds.includes(event.id),
  );
  assert.ok(ordinary.every(isBetweenNbaTeams));
});

/** @param {any} event @param {string} state @param {boolean} completed */
const setState = (event, state, completed) => {
  event.competitions[0].status.type = { state, completed, shortDetail: "" };
  event.competitions[0].status.displayClock = "2:00";
};

test("a day's scoreboard read now gives a game where it stands, over its month's copy", () => {
  const month = structuredClone(SEASON.months["202606"]);
  const day = { events: [structuredClone(findEvent(month, FINALS_OPENER))] };
  setState(day.events[0], "in", false);
  assert.equal(readGamesById([month]).get(FINALS_OPENER)?.state, "final");
  const game = readGamesById([month], [day]).get(FINALS_OPENER);
  assert.deepEqual([game?.state, game?.clock], ["live", "2:00"]);
});

test("a month's copy of a game under way stands as it was before it began until a day's scoreboard lists it", () => {
  const month = structuredClone(SEASON.months["202606"]);
  setState(findEvent(month, FINALS_OPENER), "in", false);
  const game = readGamesById([month]).get(FINALS_OPENER);
  assert.deepEqual(
    [game?.state, game?.status, game?.period, game?.clock, game?.away.score, game?.home.score],
    ["pre", "", null, null, null, null],
  );
  assert.deepEqual([game?.away.team, game?.home.team], ["NYK", "SAS"]);
  assert.equal(readGamesById([month]).size, month.events.length);
});

test("a game in a part of the season the app doesn't know is counted and left out", () => {
  const month = structuredClone(SEASON.months["202606"]);
  findEvent(month, FINALS_OPENER).season.type = 4;
  const { games, rejected } = listNbaGames([month], []);
  assert.equal(rejected, 1);
  assert.equal(games.length, month.events.length - 1);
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

test("a season's months run from its October to the June after", () => {
  assert.deepEqual(listSeasonMonths(SEASON.season), Object.keys(SEASON.months));
});

test("a day's scoreboard is asked of ESPN by its date", () => {
  assert.equal(new URL(nameDayRequest("20260605")).searchParams.get("dates"), "20260605");
});

test("ESPN's standings count only for the season they name", () => {
  assert.ok(isSeasonStandings(SEASON.standings.conferences, SEASON.season));
  assert.ok(!isSeasonStandings(SEASON.standings.conferences, SEASON.season + 1));
  assert.ok(!isSeasonStandings({ children: [] }, SEASON.season));
  assert.ok(!isSeasonStandings(null, SEASON.season));
});
