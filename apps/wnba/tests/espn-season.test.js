import test from "node:test";
import assert from "node:assert/strict";
import { listSeasonMonths, wnba } from "../worker/src/espn-season.js";
import { findTeamCodeByEspnId, listTeamCodes } from "../page/js/teams.js";
import { SEASON, readStandings } from "./espn-fake.js";

const { isSeasonStandings, listGames, nameStandingsRequest } = wnba;

const MONTHS = Object.values(SEASON.months);
const FINALS_OPENER = "401918305";
const ALL_STAR_GAME = "401857320";

/** @param {any[]} months */
const readGamesById = (months) =>
  new Map(listGames(months, []).games.map((game) => [game.id, game]));

/** @param {any} event */
const isBetweenWnbaTeams = (event) =>
  event.competitions[0].competitors.every(
    (/** @type {any} */ side) => findTeamCodeByEspnId(side.id) !== null,
  );

test("ESPN's WNBA season lists every game between two WNBA teams, and the All-Star Game, each in its phase", () => {
  const { games, rejected } = listGames(MONTHS, []);
  assert.deepEqual(rejected, { months: 0, days: 0 });
  const events = MONTHS.flatMap((month) => month.events);
  assert.equal(games.length, events.filter(isBetweenWnbaTeams).length + 1);
  assert.deepEqual(
    new Set(games.map((game) => game.phase)),
    new Set(["preseason", "regular", "playoffs"]),
  );
});

// ESPN's id for no team, a national team's, and what it gives a side still to be decided.
const UNKNOWN_TEAM = "99";
const NATIONAL_TEAM = "17475";
const UNDECIDED = "-2";

/**
 * The season with the first game of a part of it hosted by another side.
 * @param {string} phase
 * @param {string} id
 */
function hostWith(phase, id) {
  const months = structuredClone(MONTHS);
  const hosted = listGames(months, []).games.find((game) => game.phase === phase);
  const event = months.flatMap((month) => month.events).find(({ id }) => id === hosted?.id);
  const home = event.competitions[0].competitors.find(
    (/** @type {any} */ side) => side.homeAway === "home",
  );
  home.id = id;
  home.team.id = id;
  return months;
}

test("a regular season or playoff game with a team the app doesn't know counts as one it can't read", () => {
  for (const phase of ["regular", "playoffs"]) {
    const { rejected } = listGames(hostWith(phase, UNKNOWN_TEAM), []);
    assert.deepEqual(rejected, { months: 1, days: 0 }, phase);
  }
});

test("a preseason game with a national team, or a game with a side still to be decided, is left out without counting as one the app can't read", () => {
  const { games } = listGames(MONTHS, []);
  for (const months of [hostWith("preseason", NATIONAL_TEAM), hostWith("playoffs", UNDECIDED)]) {
    const listed = listGames(months, []);
    assert.deepEqual(listed.rejected, { months: 0, days: 0 });
    assert.equal(listed.games.length, games.length - 1);
  }
});

test("a WNBA playoff game reads its round, its number in the series, each team's series wins, and its networks", () => {
  assert.deepEqual(readGamesById(MONTHS).get(FINALS_OPENER), {
    id: FINALS_OPENER,
    start: "2026-10-17T19:30Z",
    isTimeSet: true,
    state: "final",
    status: "Final",
    period: 4,
    clock: null,
    home: { team: "GSV", score: 68, seriesWins: 1 },
    away: { team: "ATL", score: 64, seriesWins: 0 },
    arena: { name: "Chase Center", city: "San Francisco", state: "CA" },
    isNeutral: false,
    networks: ["NBC"],
    phase: "playoffs",
    isCupFinal: false,
    round: 3,
    number: 1,
  });
  const playoffs = listGames(MONTHS, []).games.filter((game) => game.phase === "playoffs");
  assert.deepEqual(new Set(playoffs.map((game) => game.round)), new Set([1, 2, 3]));
});

test("the All-Star Game reads its teams by their captains, as fans name them, and no WNBA team", () => {
  const game = readGamesById(MONTHS).get(ALL_STAR_GAME);
  assert.deepEqual(game?.allStar, { away: "Spoon", home: "Coop" });
  assert.deepEqual([game?.away.team, game?.home.team], [null, null]);
  assert.deepEqual([game?.phase, game?.round], ["regular", null]);
});

test("the Commissioner's Cup final reads as such, and no other game does", () => {
  const cupFinals = listGames(MONTHS, []).games.filter((game) => game.isCupFinal);
  assert.deepEqual(
    cupFinals.map((game) => [game.away.team, game.home.team]),
    [["LVA", "NYL"]],
  );
});

test("ESPN's WNBA standings place each team in the league and in its conference", () => {
  const { standings, rejected } = readStandings(SEASON.standings, undefined);
  assert.equal(rejected, 0);
  assert.equal(standings?.length, listTeamCodes(2026).length);
  assert.deepEqual(
    standings.map((row) => row.place),
    standings.map((_, index) => index + 1),
  );
  for (const conference of ["East", "West"]) {
    const places = standings.filter((row) => row.conference === conference);
    assert.deepEqual(
      places.map((row) => row.conferencePlace).toSorted((first, second) => first - second),
      places.map((_, index) => index + 1),
    );
  }
  assert.deepEqual(standings[0], {
    team: "MIN",
    conference: "West",
    wins: 33,
    losses: 11,
    place: 1,
    gamesBack: 0,
    conferencePlace: 1,
    conferenceGamesBack: 0,
    clinch: "x",
    streak: "W 1",
    lastTen: "6-4",
    pointsFor: 90.8,
    pointsAgainst: 83.7,
    margin: 7.2,
    home: "15-7",
    road: "18-4",
  });
});

test("ESPN's WNBA standings mark a team in the playoffs x and one out of them o", () => {
  const { standings } = readStandings(SEASON.standings, undefined);
  assert.deepEqual(
    standings?.map((row) => row.clinch),
    standings?.map((row) => (row.place <= 8 ? "x" : "o")),
  );
});

test("ESPN's WNBA standings take each team's record from the league-wide table and its conference place from the conference one", () => {
  const league = structuredClone(SEASON.standings.league);
  const [first] = league.standings.entries;
  /** @param {string} name @param {string} value */
  const setStat = (name, value) => {
    first.stats.find((/** @type {any} */ stat) => stat.name === name).displayValue = value;
  };
  setStat("clincher", "e");
  setStat("streak", "L9");
  setStat("gamesBehind", "2");
  const { standings } = readStandings({ ...SEASON.standings, league }, undefined);
  const saved = readStandings(SEASON.standings, undefined).standings;
  const team = findTeamCodeByEspnId(String(first.team.id));
  const listed = standings?.find((row) => row.team === team);
  const before = saved?.find((row) => row.team === team);
  assert.deepEqual([listed.clinch, listed.streak, listed.gamesBack], ["o", "L 9", 2]);
  assert.deepEqual(
    [listed.conferencePlace, listed.conferenceGamesBack],
    [before.conferencePlace, before.conferenceGamesBack],
  );
});

test("ESPN's WNBA standings stand in only once they count more games played than saved", () => {
  const { standings } = readStandings(SEASON.standings, undefined);
  assert.ok(standings);
  assert.equal(readStandings(SEASON.standings, standings).standings, null);
  const [leader, ...rest] = standings;
  const behind = [{ ...leader, wins: leader.wins - 1 }, ...rest];
  assert.deepEqual(readStandings(SEASON.standings, behind).standings, standings);
});

test("a WNBA season is asked of ESPN by its own year, league-wide apart from by conference", () => {
  const conferences = new URL(nameStandingsRequest(SEASON.season));
  const league = new URL(nameStandingsRequest(SEASON.season, { isLeagueWide: true }));
  assert.equal(Number(conferences.searchParams.get("season")), SEASON.season);
  assert.equal(conferences.searchParams.get("level"), null);
  assert.equal(league.searchParams.get("level"), "1");
});

test("a WNBA season's months run from its April to its October", () => {
  assert.deepEqual(listSeasonMonths(SEASON.season), Object.keys(SEASON.months));
});

test("ESPN's WNBA standings count only for the season they name, both tables", () => {
  const { conferences, league } = SEASON.standings;
  for (const table of [conferences, league]) {
    assert.ok(isSeasonStandings(table, SEASON.season));
    assert.ok(!isSeasonStandings(table, SEASON.season + 1));
  }
});
