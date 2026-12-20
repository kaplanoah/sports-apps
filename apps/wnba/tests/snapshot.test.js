import test from "node:test";
import assert from "node:assert/strict";
import { wnba } from "../worker/src/espn-season.js";
import { rewindSeason, SEASON } from "./espn-fake.js";
import { AFTERNOON_NOW, readAfternoonSeason, readWholeSeason } from "./season-fixtures.js";
import { BasketballSnapshot, validateSportsData } from "../../../shared/worker/sports-schema.js";

const { buildSnapshot, choosePollDelay, readEspnSeason } = wnba;

const MONTHS = Object.values(SEASON.months);
const SEASON_GAMES = wnba.listGames(MONTHS, []).games;
/** @param {any} answers @param {any[] | undefined} saved */
const readStandings = (answers, saved) => wnba.readStandings(answers, saved, SEASON_GAMES);
const EVENTS = MONTHS.flatMap((month) => month.events);
const FINALS = [
  "401918305",
  "401918306",
  "401918307",
  "401918308",
  "401918309",
  "401918310",
  "401918311",
];
const CUP_FINAL = "401857321";
const ALL_STAR_GAME = "401857320";
const AFTER_FINALS_GAME_5 = Date.parse("2026-10-28T12:00Z");
const AFTER_CUP_FINAL = Date.parse("2026-07-01T12:00Z");

/** @param {string} espnId */
const nameGameId = (espnId) => `game-${espnId}`;
const GAME_IDS = new Map(EVENTS.map((event) => [event.id, nameGameId(event.id)]));

/**
 * The recorded season with one game's ESPN competition changed.
 * @param {string} espnId
 * @param {(competition: any) => void} change
 */
function changeCompetition(espnId, change) {
  const months = structuredClone(MONTHS);
  const event = months.flatMap((month) => month.events).find((each) => each.id === espnId);
  change(event.competitions[0]);
  return months;
}

/**
 * @param {{ months?: any[], days?: any[], standings?: { conferences: any, league: any } | null }} [reads]
 * @param {Partial<Parameters<typeof buildSnapshot>[1]>} [options]
 */
const buildSeason = (
  { months = MONTHS, days = [], standings = SEASON.standings } = {},
  options = {},
) =>
  buildSnapshot(
    { espn: readEspnSeason(months, days), standings },
    { season: 2026, gameIds: GAME_IDS, now: Date.parse("2026-12-20T12:00Z"), ...options },
  );

/** @param {any[]} series */
const describeSeries = (series) =>
  series
    .map(
      ({ id, top, bottom, winner }) =>
        `${id} ${top.team} ${top.seed} ${top.wins}, ${bottom.team} ${bottom.seed} ${bottom.wins}, ${winner}`,
    )
    .sort();

/** @param {{ id: string }[]} games */
const listIds = (games) => games.map((game) => game.id);

const BRACKET = [
  "1-0 MIN 1 0, NYL 8 2, NYL",
  "1-1 GSV 2 2, DAL 7 1, GSV",
  "1-2 LVA 3 2, IND 6 1, LVA",
  "1-3 ATL 4 2, WAS 5 0, ATL",
  "2-0 ATL 4 3, NYL 8 0, ATL",
  "2-1 GSV 2 3, LVA 3 0, GSV",
  "3-0 GSV 2 4, ATL 4 3, GSV",
];

test("the WNBA's playoff series come from its playoff games, each in its place in the bracket with its teams' league-wide seeds and wins", () => {
  const snapshot = buildSeason();
  assert.deepEqual(describeSeries(snapshot.series), BRACKET);
  assert.deepEqual(snapshot.missing, []);
  assert.ok(snapshot.series.every((series) => series.nextGame === null));
  assert.ok(snapshot.games.every((game) => game.round !== null));
});

test("without ESPN's standings, the saved ones seed the playoffs, and the standings are missing", () => {
  const saved = readStandings(SEASON.standings, undefined).standings ?? [];
  const snapshot = buildSeason({ standings: null }, { savedStandings: saved });
  assert.deepEqual(describeSeries(snapshot.series), BRACKET);
  assert.deepEqual(snapshot.standings, saved);
  assert.deepEqual(snapshot.missing, ["standings"]);
});

test("during the best-of-seven Finals, its next game is its first not finished, and only the games it may not need are if needed", () => {
  const snapshot = buildSeason(
    { months: Object.values(rewindSeason(AFTER_FINALS_GAME_5)) },
    { now: AFTER_FINALS_GAME_5 },
  );
  const finals = snapshot.series.find((series) => series.id === "3-0");
  assert.deepEqual(
    [finals?.top, finals?.bottom, finals?.winner, finals?.nextGame],
    [
      { team: "GSV", seed: 2, wins: 3 },
      { team: "ATL", seed: 4, wins: 2 },
      null,
      { id: nameGameId(FINALS[5]), start: "2026-10-29T16:30Z" },
    ],
  );
  const ifNeeded = snapshot.games
    .filter((game) => game.series === "3-0" && game.isIfNeeded)
    .map((game) => game.id);
  assert.deepEqual(ifNeeded, [nameGameId(FINALS[6])]);
});

test("a team's nearest games come from its whole season, regular season and all, while the record's games are the playoffs alone", () => {
  const snapshot = buildSeason();
  assert.ok(snapshot.games.every((game) => game.round !== null));
  /** @param {string} team */
  const nearestOf = (team) =>
    listIds(
      snapshot.nearestGames.filter((game) => game.home.team === team || game.away.team === team),
    );
  assert.deepEqual(nearestOf("SEA"), [nameGameId("401857214")]);
  assert.deepEqual(nearestOf("ATL"), ["401918019", "401918299", FINALS[6]].map(nameGameId));
});

test("the Commissioner's Cup final counts among a team's nearest games, where the preseason and the All-Star Game never do", () => {
  const snapshot = buildSeason(
    { months: Object.values(rewindSeason(AFTER_CUP_FINAL)) },
    { now: AFTER_CUP_FINAL },
  );
  const nearest = new Set(listIds(snapshot.nearestGames));
  const cupFinal = snapshot.nearestGames.find((game) => game.id === nameGameId(CUP_FINAL));
  assert.equal(cupFinal?.isCupFinal, true);
  const preseason = EVENTS.filter((event) => event.season.type === 1);
  assert.ok(preseason.length);
  assert.ok(preseason.every((event) => !nearest.has(nameGameId(event.id))));
  assert.equal(nearest.has(nameGameId(ALL_STAR_GAME)), false);
  assert.equal(listIds(snapshot.games).includes(nameGameId(ALL_STAR_GAME)), false);
});

test("the schedule lists the season from its first regular-season game in order, with no preseason, and a score only on a final", () => {
  const now = Date.parse("2026-08-01T12:00Z");
  const { schedule } = buildSeason({ months: Object.values(rewindSeason(now)) }, { now });
  const ids = new Set(listIds(schedule));
  const preseason = EVENTS.filter((event) => event.season.type === 1);
  assert.ok(preseason.every((event) => !ids.has(nameGameId(event.id))));
  assert.equal(schedule.length, 356);
  assert.equal(schedule[0].start, "2026-05-08T23:30Z");
  const starts = schedule.map((game) => Date.parse(game.start));
  assert.ok(starts.every((start, index) => index === 0 || starts[index - 1] <= start));
  const scored = schedule.filter((game) => game.home.score !== null);
  assert.ok(scored.length && scored.length < schedule.length);
  assert.ok(scored.every((game) => game.state === "final"));
});

test("the All-Star Game is in the schedule, its teams named for their captains, and only it", () => {
  const { schedule } = buildSeason();
  const allStar = schedule.filter((game) => game.allStar);
  assert.deepEqual(listIds(allStar), [nameGameId(ALL_STAR_GAME)]);
  assert.deepEqual(allStar[0].allStar, { away: "Spoon", home: "Coop" });
});

test("every game carries its arena, and says it's on a neutral floor only where ESPN says so", () => {
  const { schedule } = buildSeason();
  assert.ok(schedule.every((game) => game.arena));
  const firstRoundOpener = schedule.find((game) => game.id === nameGameId("401918014"));
  assert.deepEqual(firstRoundOpener?.arena, {
    name: "Target Center",
    city: "Minneapolis",
    state: "MN",
  });
  const neutral = schedule.filter((game) => "isNeutral" in game);
  assert.deepEqual(
    neutral.map((game) => [game.id, game.isNeutral, game.arena?.name]),
    [[nameGameId("401857136"), true, "Galen Center"]],
  );
});

test("a game's national channels come before its teams' own, each once", () => {
  const months = changeCompetition("401918014", (competition) => {
    competition.broadcasts = [
      { market: "home", names: ["Monumental"] },
      { market: "national", names: ["ESPN", "Disney+"] },
      { market: "away", names: ["Peachtree TV", "ESPN"] },
    ];
  });
  const game = buildSeason({ months }).games.find((each) => each.id === nameGameId("401918014"));
  assert.deepEqual(game?.networks, ["ESPN", "Disney+", "Monumental", "Peachtree TV"]);
});

test("every game the season lists carries the season", () => {
  const snapshot = buildSeason();
  const listed = [...snapshot.schedule, ...snapshot.games, ...snapshot.nearestGames];
  assert.ok(listed.length);
  assert.ok(listed.every((game) => game.season === 2026));
});

/**
 * Each field a record's lists' items hold, by list, as a path like "games.away.team".
 * @param {any} record
 */
function listFields(record) {
  const fields = new Set();
  /** @param {any} value @param {string} path */
  const visit = (value, path) => {
    if (Array.isArray(value)) value.forEach((item) => visit(item, path));
    else if (value && typeof value === "object")
      for (const [name, part] of Object.entries(value)) {
        fields.add(`${path}${name}`);
        visit(part, `${path}${name}.`);
      }
  };
  visit(record, "");
  return fields;
}

test("the record the page's tests read is one the season's snapshot could write", () => {
  const now = Date.parse(AFTERNOON_NOW);
  const fresh = listFields(buildSeason({ months: Object.values(rewindSeason(now)) }, { now }));
  for (const record of [readAfternoonSeason(), readWholeSeason()]) {
    assert.doesNotThrow(() => validateSportsData(BasketballSnapshot, record));
    assert.deepEqual(
      [...listFields(record)].filter((field) => !fresh.has(field)),
      [],
    );
  }
});

/** @param {number} period @param {string | null} clock */
function pollDuringFinalsGame(period, clock) {
  const snapshot = buildSeason(
    { months: Object.values(rewindSeason(AFTER_FINALS_GAME_5)) },
    { now: AFTER_FINALS_GAME_5 },
  );
  const games = snapshot.games.map((game) =>
    game.id === nameGameId(FINALS[5]) ? { ...game, state: "live", period, clock } : game,
  );
  return choosePollDelay({ ...snapshot, games }, AFTER_FINALS_GAME_5);
}

test("the last five minutes of the 4th quarter, and all of overtime, are followed more closely than the rest of a game", () => {
  assert.equal(pollDuringFinalsGame(3, "1:12"), 15 * 1000);
  assert.equal(pollDuringFinalsGame(4, "5:01"), 15 * 1000);
  assert.equal(pollDuringFinalsGame(4, "5:00"), 5 * 1000);
  assert.equal(pollDuringFinalsGame(4, "45.2"), 5 * 1000);
  assert.equal(pollDuringFinalsGame(5, "5:00"), 5 * 1000);
  assert.equal(pollDuringFinalsGame(6, null), 5 * 1000);
});
