import test from "node:test";
import assert from "node:assert/strict";
import { nba } from "../worker/src/espn-season.js";
import { SEASON } from "./espn-fake.js";

const { buildSnapshot, choosePollDelay, readEspnSeason } = nba;

const MONTHS = Object.values(SEASON.months);
const SEASON_GAMES = nba.listGames(MONTHS, []).games;
/** @param {any} answers @param {any[] | undefined} saved */
const readStandings = (answers, saved) => nba.readStandings(answers, saved, SEASON_GAMES);
const EVENTS = MONTHS.flatMap((month) => month.events);
const FINALS = ["401859963", "401859964", "401859965", "401859966", "401859967"];
const AFTER_FINALS_OPENER = Date.parse("2026-06-05T12:00Z");

/** @param {string} espnId */
const nameGameId = (espnId) => `game-${espnId}`;
const GAME_IDS = new Map(EVENTS.map((event) => [event.id, nameGameId(event.id)]));

/** @param {any} event */
function rewindEvent(event) {
  const competition = event.competitions[0];
  competition.status = { period: 0, type: { state: "pre", completed: false, shortDetail: "" } };
  for (const side of competition.competitors) delete side.score;
}

// The season as ESPN's months had it at `now`, each game after it yet to start.
/** @param {number} now */
function rewindMonths(now) {
  const months = structuredClone(MONTHS);
  for (const event of months.flatMap((month) => month.events))
    if (Date.parse(event.date) > now) rewindEvent(event);
  return months;
}

/**
 * @param {{ months?: any[], days?: any[], standings?: { conferences: any } | null }} [reads]
 * @param {Partial<Parameters<typeof buildSnapshot>[1]>} [options]
 */
const buildSeason = (
  { months = MONTHS, days = [], standings = SEASON.standings } = {},
  options = {},
) =>
  buildSnapshot(
    { espn: readEspnSeason(months, days), standings },
    { season: 2025, gameIds: GAME_IDS, now: Date.parse("2026-12-16T12:00Z"), ...options },
  );

/** @param {any[]} series */
const describeSeries = (series) =>
  series
    .map(
      ({ id, top, bottom, winner }) =>
        `${id} ${top.team} ${top.seed} ${top.wins}, ${bottom.team} ${bottom.seed} ${bottom.wins}, ${winner}`,
    )
    .sort();

const BRACKET = [
  "1-1 DET 1 4, ORL 8 3, DET",
  "1-2 CLE 4 4, TOR 5 3, CLE",
  "1-3 NYK 3 4, ATL 6 2, NYK",
  "1-4 BOS 2 3, PHI 7 4, PHI",
  "1-5 OKC 1 4, PHX 8 0, OKC",
  "1-6 LAL 4 4, HOU 5 2, LAL",
  "1-7 DEN 3 2, MIN 6 4, MIN",
  "1-8 SAS 2 4, POR 7 1, SAS",
  "2-1 DET 1 3, CLE 4 4, CLE",
  "2-2 NYK 3 4, PHI 7 0, NYK",
  "2-3 OKC 1 4, LAL 4 0, OKC",
  "2-4 SAS 2 4, MIN 6 2, SAS",
  "3-1 NYK 3 4, CLE 4 0, NYK",
  "3-2 OKC 1 3, SAS 2 4, SAS",
  "4-1 SAS 2 1, NYK 3 4, NYK",
];

test("the NBA's playoff series come from its playoff games, each in its place in the bracket with its teams' seeds and wins", () => {
  const snapshot = buildSeason();
  assert.deepEqual(describeSeries(snapshot.series), BRACKET);
  assert.deepEqual(snapshot.missing, []);
  assert.ok(snapshot.series.every((series) => series.nextGame === null));
});

test("a team from the play-in takes the seed its first-round opponent leaves it, wherever the standings place it", () => {
  const standings = readStandings(SEASON.standings, undefined).standings ?? [];
  const beforePlayIn = standings.map((row) =>
    row.team === "ORL"
      ? { ...row, conferencePlace: 9 }
      : row.team === "CHA"
        ? { ...row, conferencePlace: 8 }
        : row,
  );
  const snapshot = buildSeason({ standings: null }, { savedStandings: beforePlayIn });
  assert.deepEqual(describeSeries(snapshot.series), BRACKET);
});

test("without ESPN's standings, the saved ones seed the playoffs, and the standings are missing", () => {
  const saved = readStandings(SEASON.standings, undefined).standings ?? [];
  const snapshot = buildSeason({ standings: null }, { savedStandings: saved });
  assert.deepEqual(describeSeries(snapshot.series), BRACKET);
  assert.deepEqual(snapshot.standings, saved);
  assert.deepEqual(snapshot.missing, ["standings"]);
});

test("a month ESPN didn't answer is missing, where every month read is not", () => {
  assert.deepEqual(buildSeason().missing, []);
  assert.deepEqual(buildSeason({ months: [...MONTHS.slice(1), null] }).missing, ["months"]);
});

test("a season ESPN lists no games of isn't listed, where one it does is", () => {
  assert.equal(buildSeason().listsSeason, true);
  const empty = MONTHS.map((month) => ({ ...month, events: [] }));
  assert.equal(buildSeason({ months: empty, standings: null }).listsSeason, false);
});

test("before the season's first game, no standings are missing", () => {
  const before = Date.parse(EVENTS[0].date) - 1;
  const snapshot = buildSeason({ months: rewindMonths(before), standings: null }, { now: before });
  assert.deepEqual(snapshot.missing, []);
  assert.deepEqual(buildSeason({ standings: null }).missing, ["standings"]);
});

test("with no standings at all, the playoff games keep their rounds but no series or seeds", () => {
  const snapshot = buildSeason({ standings: null });
  assert.deepEqual(snapshot.series, []);
  assert.deepEqual(snapshot.standings, []);
  assert.equal(snapshot.games.length, 85);
  assert.ok(snapshot.games.every((game) => game.round !== null && game.series === null));
  assert.ok(snapshot.games.every((game) => game.home.seed === null && game.away.seed === null));
});

test("the schedule lists each game from the regular season on by the store's id for it, and leaves out one the store has no id for", () => {
  const gameIds = new Map(GAME_IDS);
  gameIds.delete(FINALS[4]);
  const snapshot = buildSeason({}, { gameIds });
  const ids = new Set(snapshot.schedule.map((game) => game.id));
  const preseason = EVENTS.filter((event) => event.season.type === 1);
  assert.ok(preseason.length);
  assert.ok(preseason.every((event) => !ids.has(nameGameId(event.id))));
  assert.equal(ids.has(nameGameId(FINALS[3])), true);
  assert.equal(ids.has(nameGameId(FINALS[4])), false);
  assert.ok([...ids].every((id) => id.startsWith("game-")));
});

test("a play-in game is listed outside the playoffs, with no seeds", () => {
  const playIn = EVENTS.filter((event) => event.season.type === 5).map((event) =>
    nameGameId(event.id),
  );
  const schedule = buildSeason().schedule.filter((game) => playIn.includes(game.id));
  assert.equal(schedule.length, playIn.length);
  assert.ok(
    schedule.every(
      (game) =>
        game.round === null &&
        game.series === null &&
        game.home.seed === null &&
        game.away.seed === null,
    ),
  );
});

test("during a series, its next game is its first not finished, and only the games it may not need are if needed", () => {
  const snapshot = buildSeason(
    { months: rewindMonths(AFTER_FINALS_OPENER) },
    { now: AFTER_FINALS_OPENER },
  );
  const finals = snapshot.series.find((series) => series.id === "4-1");
  assert.deepEqual(
    [finals?.top, finals?.bottom, finals?.winner, finals?.nextGame],
    [
      { team: "SAS", seed: 2, wins: 0 },
      { team: "NYK", seed: 3, wins: 1 },
      null,
      { id: nameGameId(FINALS[1]), start: "2026-06-06T00:30Z" },
    ],
  );
  const ifNeeded = snapshot.games
    .filter((game) => game.series === "4-1" && game.isIfNeeded)
    .map((game) => game.id);
  assert.deepEqual(ifNeeded, [nameGameId(FINALS[4])]);
  const nearest = new Set(snapshot.nearestGames.map((game) => game.id));
  assert.ok(nearest.has(nameGameId(FINALS[0])) && nearest.has(nameGameId(FINALS[1])));
});

test("a game its month's copy has under way stays its series' next game, and is read again soon, until a day's scoreboard says where it stands", () => {
  const start = Date.parse("2026-06-06T00:30Z");
  const now = start + 30 * 60 * 1000;
  const months = rewindMonths(start - 1);
  const event = months.flatMap((month) => month.events).find((each) => each.id === FINALS[1]);
  event.competitions[0].status = { period: 2, type: { state: "in", completed: false } };
  const snapshot = buildSeason({ months }, { now });
  const finals = snapshot.series.find((series) => series.id === "4-1");
  assert.equal(finals?.nextGame?.id, nameGameId(FINALS[1]));
  const game = snapshot.games.find((each) => each.id === nameGameId(FINALS[1]));
  assert.equal(game?.state, "pre");
  const read = buildSeason({ months, days: [{ events: [event] }] }, { now });
  assert.equal(read.games.find((each) => each.id === game?.id)?.state, "live");
  assert.equal(choosePollDelay(snapshot, now), choosePollDelay(read, now));
});

test("every game the season lists carries the season", () => {
  const snapshot = buildSeason();
  const listed = [...snapshot.schedule, ...snapshot.games, ...snapshot.nearestGames];
  assert.ok(listed.length);
  assert.ok(listed.every((game) => game.season === 2025));
});

/** @param {number} period @param {string} clock */
function pollDuringFinalsGame(period, clock) {
  const snapshot = buildSeason(
    { months: rewindMonths(AFTER_FINALS_OPENER) },
    { now: AFTER_FINALS_OPENER },
  );
  const games = snapshot.games.map((game) =>
    game.id === nameGameId(FINALS[1]) ? { ...game, state: "live", period, clock } : game,
  );
  return choosePollDelay({ ...snapshot, games }, AFTER_FINALS_OPENER);
}

test("the last five minutes of the 4th quarter are followed more closely than the rest of a game", () => {
  assert.equal(pollDuringFinalsGame(3, "2:00"), 15 * 1000);
  assert.equal(pollDuringFinalsGame(4, "6:00"), 15 * 1000);
  assert.equal(pollDuringFinalsGame(4, "2:00"), 5 * 1000);
});
