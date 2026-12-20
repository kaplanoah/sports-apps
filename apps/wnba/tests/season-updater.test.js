import test from "node:test";
import assert from "node:assert/strict";
import { nameSchedulePath, nameSeasonPath } from "../../../shared/page/store-path.js";
import { listUpcomingMeetings } from "../worker/src/adapters/preview.js";
import { wnba } from "../worker/src/espn-season.js";
import {
  listNotifications,
  listReminderGames,
  saveSnapshot,
} from "../worker/src/season-updater.js";
import { createDocs } from "../../../tests/job-context.js";
import { testSeasonUpdater } from "../../../tests/season-updater-contract.js";
import { settle } from "../../../tests/settle.js";
import { SEASON } from "./espn-fake.js";

const { buildSnapshot, describeSnapshotStatus, loadCurrentSnapshot, readEspnSeason, readUpdates } =
  wnba;

const MONTHS = Object.values(SEASON.months);
const GAME_IDS = new Map(
  MONTHS.flatMap((month) => month.events).map((event) => [event.id, `game-${event.id}`]),
);

/**
 * @param {any[]} months ESPN's scoreboards of the season's months, null for one that didn't answer
 * @param {string} [asOf] when the Worker read them
 * @param {any[]} [days] ESPN's scoreboards of the days it read then
 */
const buildSeason = (months, asOf = "2026-12-20T12:00:00.000Z", days = []) =>
  buildSnapshot(
    { espn: readEspnSeason(months, days), standings: SEASON.standings },
    { season: 2026, gameIds: GAME_IDS, now: Date.parse(asOf) },
  );

// The 2026 season, once the Finals were over.
const SNAPSHOT = buildSeason(MONTHS);

testSeasonUpdater({
  snapshot: SNAPSHOT,
  saveSnapshot,
  omitStandings: (snapshot) => ({ ...snapshot, standings: [], missing: ["standings"] }),
  advanceStandings: (snapshot) => ({
    ...snapshot,
    standings: snapshot.standings.map((row, index) =>
      index === 0 ? { ...row, wins: row.wins + 1 } : row,
    ),
  }),
});

// The Finals' Game 7, which decided them, and Game 6, which tied them.
const GAME_SEVEN = "game-401918311";
const GAME_SIX = "game-401918310";
const FINALS = "3-0";

/** @param {any[]} games @param {string} id */
const findGame = (games, id) => games.find((game) => game.id === id);

/**
 * Each copy of a game, changed: among the playoff games, a team's nearest games, and the schedule.
 * @param {any} snapshot
 * @param {string} id
 * @param {object} change
 */
function changeGame(snapshot, id, change) {
  /** @param {any[]} games */
  const changeIn = (games) => games.map((game) => (game.id === id ? { ...game, ...change } : game));
  return {
    ...snapshot,
    games: changeIn(snapshot.games),
    nearestGames: changeIn(snapshot.nearestGames),
    schedule: changeIn(snapshot.schedule),
  };
}

/**
 * The season's months with Game 7 as ESPN lists it before it ends, the Finals tied, and that game.
 * @param {object} status ESPN's status of the game
 * @param {[number, number]} score the away team's points and the home team's
 */
function listMonthsBeforeGameSeven(status, [away, home]) {
  const months = structuredClone(MONTHS);
  const event = months.flatMap((month) => month.events).find((each) => each.id === "401918311");
  const [competition] = event.competitions;
  competition.status = status;
  for (const side of competition.competitors)
    side.score = String(side.homeAway === "home" ? home : away);
  for (const team of competition.series.competitors) team.wins = 3;
  return { months, event };
}

/**
 * The season with Game 7 under way at the half, as that day's scoreboard has it.
 * @param {[number, number]} [score] the away team's points and the home team's
 */
function playGameSeven(score = [41, 38]) {
  const { months, event } = listMonthsBeforeGameSeven(
    {
      period: 2,
      displayClock: "0.0",
      type: { state: "in", completed: false, shortDetail: "Half" },
    },
    score,
  );
  return buildSeason(months, "2026-11-01T01:00:00.000Z", [{ events: [event] }]);
}

/** The season the day before Game 7. */
const scheduleGameSeven = () =>
  buildSeason(
    listMonthsBeforeGameSeven(
      { period: 0, displayClock: "0.0", type: { state: "pre", completed: false, shortDetail: "" } },
      [0, 0],
    ).months,
    "2026-10-31T12:00:00.000Z",
  );

/** The season as Game 7 ends, read at `asOf`. @param {string} asOf */
const endGameSeven = (asOf) => buildSeason(MONTHS, asOf);

/** @param {any} docs */
const readSavedSchedule = (docs) => docs.read(nameSchedulePath(2026));

test("the season saves its playoff games, series, and standings, and its schedule apart", async () => {
  const docs = createDocs();
  await saveSnapshot(docs, SNAPSHOT);

  assert.deepEqual(docs.writes, [nameSeasonPath(2026), nameSchedulePath(2026)]);
  const saved = await readUpdates(docs, 2026);
  assert.equal(saved.version, SNAPSHOT.version);
  assert.equal(saved.games.length, 23);
  assert.equal(saved.series.length, 7);
  assert.equal(saved.standings.length, 15);
  assert.ok(!("schedule" in saved));
  const schedule = await readSavedSchedule(docs);
  assert.equal(schedule.games.length, SNAPSHOT.schedule.length);
  assert.ok(schedule.games.some((/** @type {any} */ game) => game.round === null));
  assert.ok(schedule.games.some((/** @type {any} */ game) => game.round === 3));
});

test("a season saved before its playoffs lists no playoff games, which the game details job reads its nearest finals beside", async () => {
  const beforePlayoffs = MONTHS.map((month) => ({
    ...month,
    events: month.events.filter(
      (/** @type {any} */ event) => Date.parse(event.date) < Date.parse("2026-09-27T00:00Z"),
    ),
  }));
  const docs = createDocs();
  await saveSnapshot(docs, buildSeason(beforePlayoffs));

  const saved = await readUpdates(docs, 2026);
  assert.deepEqual(saved.games, []);
  assert.ok(saved.nearestGames.some((/** @type {any} */ game) => game.state === "final"));
});

test("the season's games are saved again only as a game ends, not while one is played", async () => {
  const docs = createDocs();
  await saveSnapshot(docs, playGameSeven([20, 18]));
  docs.writes.length = 0;

  await saveSnapshot(docs, playGameSeven());
  assert.ok(!docs.writes.includes(nameSchedulePath(2026)));
  assert.equal(findGame((await readUpdates(docs, 2026)).games, GAME_SEVEN).away.score, 41);

  await saveSnapshot(docs, endGameSeven("2026-11-01T02:30:00.000Z"));
  assert.ok(docs.writes.includes(nameSchedulePath(2026)));
  const final = findGame((await readSavedSchedule(docs)).games, GAME_SEVEN);
  assert.equal(final.state, "final");
  assert.deepEqual([final.away.score, final.home.score], [63, 68]);
});

test("a saved final stays final when a later read has the game under way again", async () => {
  const docs = createDocs();
  await saveSnapshot(docs, SNAPSHOT);

  await saveSnapshot(docs, playGameSeven());

  const game = findGame((await readUpdates(docs, 2026)).games, GAME_SEVEN);
  const scheduled = findGame((await readSavedSchedule(docs)).games, GAME_SEVEN);
  for (const each of [game, scheduled])
    assert.deepEqual([each.state, each.away.score, each.home.score], ["final", 63, 68]);
  const saved = (await readUpdates(docs, 2026)).series;
  assert.equal(findGame(saved, FINALS).winner, "GSV");
});

/** @param {any} snapshot @param {string} id */
const dropGame = (snapshot, id) => ({
  ...snapshot,
  games: snapshot.games.filter((/** @type {any} */ game) => game.id !== id),
  nearestGames: snapshot.nearestGames.filter((/** @type {any} */ game) => game.id !== id),
  schedule: snapshot.schedule.filter((/** @type {any} */ game) => game.id !== id),
});

test("while a month doesn't answer, no game is taken away, and the series and each team's nearest games stay as they were", async () => {
  const docs = createDocs();
  await saveSnapshot(docs, SNAPSHOT);
  const record = await readUpdates(docs, 2026);
  const schedule = await readSavedSchedule(docs);

  const withoutOctober = MONTHS.map((month) =>
    month.events.some((/** @type {any} */ event) => event.id === "401918311") ? null : month,
  );
  const snapshot = buildSeason(withoutOctober);
  assert.deepEqual(snapshot.missing, ["months"]);
  await saveSnapshot(docs, snapshot);

  const saved = await readUpdates(docs, 2026);
  assert.deepEqual(saved.games, record.games);
  assert.deepEqual(saved.nearestGames, record.nearestGames);
  assert.deepEqual(saved.series, record.series);
  assert.deepEqual(await readSavedSchedule(docs), schedule);
});

test("a game ESPN stops listing is taken away once every month answered, but not by a month's kept answer", async () => {
  const docs = createDocs();
  await saveSnapshot(docs, SNAPSHOT);
  await saveSnapshot(docs, {
    ...dropGame(SNAPSHOT, GAME_SIX),
    failures: { months: "ESPN answered 503" },
  });
  assert.ok(findGame((await readSavedSchedule(docs)).games, GAME_SIX));

  await saveSnapshot(docs, dropGame(SNAPSHOT, GAME_SIX));
  assert.equal(findGame((await readUpdates(docs, 2026)).games, GAME_SIX), undefined);
  assert.equal(findGame((await readSavedSchedule(docs)).games, GAME_SIX), undefined);
});

test("a game ends when it's first found final after being seen live, and keeps that end", async () => {
  const docs = createDocs();
  await saveSnapshot(docs, playGameSeven());
  await saveSnapshot(docs, endGameSeven("2026-11-01T02:12:00.000Z"));
  await saveSnapshot(docs, endGameSeven("2026-11-01T02:40:00.000Z"));
  const saved = await readUpdates(docs, 2026);
  assert.equal(findGame(saved.games, GAME_SEVEN).end, "2026-11-01T02:12:00.000Z");
});

test("a game's end from ESPN replaces the one the Worker found, and keeps when the Worker first found it final", async () => {
  const docs = createDocs();
  await saveSnapshot(docs, playGameSeven());
  await saveSnapshot(docs, endGameSeven("2026-11-01T02:12:00.000Z"));
  await saveSnapshot(docs, {
    ...changeGame(SNAPSHOT, GAME_SEVEN, { end: "2026-11-01T02:11:27.000Z" }),
    asOf: "2026-11-01T02:14:00.000Z",
  });
  const game = findGame((await readUpdates(docs, 2026)).games, GAME_SEVEN);
  assert.equal(game.end, "2026-11-01T02:11:27.000Z");
  assert.equal(game.finalAt, "2026-11-01T02:12:00.000Z");
});

test("a game found final without being seen live has no end, and one final at its first save has no time it was found final", async () => {
  const docs = createDocs();
  await saveSnapshot(docs, scheduleGameSeven());
  await saveSnapshot(docs, endGameSeven("2026-11-01T05:00:00.000Z"));
  const saved = await readUpdates(docs, 2026);
  const game = findGame(saved.games, GAME_SEVEN);
  assert.equal(game.end, undefined);
  assert.equal(game.finalAt, "2026-11-01T05:00:00.000Z");
  const earlier = findGame(saved.games, GAME_SIX);
  assert.deepEqual([earlier.end, earlier.finalAt], [undefined, undefined]);
});

test("a game's nearest-games copy keeps its end but not when it was found final, which only the Updates box reads", async () => {
  const docs = createDocs();
  await saveSnapshot(docs, playGameSeven());
  await saveSnapshot(docs, endGameSeven("2026-11-01T02:12:00.000Z"));
  const saved = await readUpdates(docs, 2026);
  const nearest = findGame(saved.nearestGames, GAME_SEVEN);
  assert.equal(nearest.end, "2026-11-01T02:12:00.000Z");
  assert.equal(nearest.finalAt, undefined);
});

const LEADERS = { points: [{ player: "player-1", value: 24.5 }] };

test("an update leaves the top scorers as the player job saved them, even one that changes the season", async () => {
  const docs = createDocs();
  await saveSnapshot(docs, playGameSeven());
  await docs.write(nameSeasonPath(2026), { ...(await readUpdates(docs, 2026)), leaders: LEADERS });

  await saveSnapshot(docs, endGameSeven("2026-11-01T02:12:00.000Z"));

  const saved = await readUpdates(docs, 2026);
  assert.equal(findGame(saved.games, GAME_SEVEN).state, "final");
  assert.deepEqual(saved.leaders, LEADERS);
});

test("an update and the player job that change the season at once each keep the other's change", async () => {
  const docs = createDocs();
  await saveSnapshot(docs, playGameSeven());
  // The store answers a read a moment later, as Cloudflare's storage does.
  const { read } = docs;
  docs.read = async (/** @type {string} */ key) => {
    const doc = await read(key);
    await settle();
    return doc;
  };

  await Promise.all([
    saveSnapshot(docs, endGameSeven("2026-11-01T02:12:00.000Z")),
    docs.update(nameSeasonPath(2026), (/** @type {any} */ record) => ({
      ...record,
      leaders: LEADERS,
    })),
  ]);

  const saved = await readUpdates(docs, 2026);
  assert.equal(findGame(saved.games, GAME_SEVEN).state, "final");
  assert.deepEqual(saved.leaders, LEADERS);
});

// Game 7 before it was played, with each upcoming game's meetings, as the Worker reads them.
const BEFORE_GAME_SEVEN = (() => {
  const snapshot = scheduleGameSeven();
  return { ...snapshot, meetings: listUpcomingMeetings(snapshot.schedule, snapshot) };
})();

test("each upcoming game's meetings are saved for its two teams, only when they change, and stay as they were while a month doesn't answer", async () => {
  const docs = createDocs();
  await saveSnapshot(docs, BEFORE_GAME_SEVEN);
  await saveSnapshot(docs, BEFORE_GAME_SEVEN);

  const listMeetingWrites = () => docs.writes.filter((key) => key.startsWith("meetings/"));
  assert.deepEqual(listMeetingWrites(), ["meetings/2026-ATL-GSV"]);
  const saved = await docs.read("meetings/2026-ATL-GSV");
  assert.deepEqual(saved.teams, ["ATL", "GSV"]);
  assert.deepEqual(
    saved.meetings.map((/** @type {any} */ meeting) => meeting.start),
    ["2026-06-25T02:00Z", "2026-06-27T02:00Z", "2026-07-04T17:00Z"],
  );

  const changed = structuredClone(BEFORE_GAME_SEVEN);
  changed.meetings[0].meetings.pop();
  await saveSnapshot(docs, { ...changed, missing: ["months"] });
  assert.equal(listMeetingWrites().length, 1);
  await saveSnapshot(docs, changed);
  assert.equal(listMeetingWrites().length, 2);
});

/** @param {object} reads which of the snapshot's reads failed, and why */
const readWithFailures = (reads) => ({ ...BEFORE_GAME_SEVEN, failures: reads });

test("the reminders list each playoff game to come whose time is set", () => {
  const [reminder] = /** @type {any[]} */ (listReminderGames(BEFORE_GAME_SEVEN));
  assert.deepEqual(
    [reminder.id, reminder.away, reminder.home, reminder.start],
    [GAME_SEVEN, "Dream", "Valkyries", Date.parse("2026-11-01T00:00Z")],
  );
  /** @param {object} change */
  const listChanged = (change) =>
    listReminderGames(changeGame(BEFORE_GAME_SEVEN, GAME_SEVEN, change));
  for (const change of [
    { state: "live" },
    { state: "final" },
    { status: "Postponed" },
    { isTimeSet: false },
    { isIfNeeded: true },
  ])
    assert.deepEqual(listChanged(change), [], JSON.stringify(change));
});

test("the reminders wait for a read whose months and days all answered fresh", () => {
  assert.equal(listReminderGames({ ...BEFORE_GAME_SEVEN, missing: ["months"] }), null);
  assert.equal(listReminderGames(readWithFailures({ months: "ESPN answered 503" })), null);
  assert.equal(listReminderGames(readWithFailures({ days: "ESPN answered 503" })), null);
  assert.ok(listReminderGames(readWithFailures({ standings: "ESPN answered 503" }))?.length);
});

test("a game that decides its series is news, worded as the Updates box words it", () => {
  const notifications = listNotifications({
    before: playGameSeven(),
    after: SNAPSHOT,
    now: Date.parse("2026-11-01T02:30:00.000Z"),
  });
  assert.deepEqual(notifications, [
    {
      title: "Valkyries beat the Dream 68-63 to win the WNBA Finals 4-3",
      body: "",
      tag: `final:${GAME_SEVEN}`,
    },
  ]);
});

test("a game that leaves its series going is news, its result and where the series stands the title", () => {
  const before = changeGame(SNAPSHOT, GAME_SIX, { state: "live" });
  const notifications = listNotifications({
    before: { games: before.games },
    after: { games: SNAPSHOT.games.filter((game) => game.id !== GAME_SEVEN) },
    now: Date.parse("2026-10-29T19:00:00.000Z"),
  });
  assert.deepEqual(notifications, [
    {
      title: "Dream beat the Valkyries 80-69 in Game\u00a06, tie the WNBA Finals 3-3",
      body: "",
      tag: `final:${GAME_SIX}`,
    },
  ]);
});

test("games already finished, or found finished long after, aren't news", () => {
  assert.deepEqual(
    listNotifications({ before: SNAPSHOT, after: SNAPSHOT, now: Date.parse("2026-11-01T02:30Z") }),
    [],
  );
  assert.deepEqual(
    listNotifications({
      before: playGameSeven(),
      after: SNAPSHOT,
      now: Date.parse("2026-11-02T12:00:00.000Z"),
    }),
    [],
  );
});

/**
 * A loader whose seasons each list their games or not, noting each season it loads.
 * @param {Record<number, boolean>} listed
 */
function createLoader(listed) {
  /** @type {number[]} */
  const loaded = [];
  /** @param {number} season */
  const loadSnapshot = async (season) => {
    loaded.push(season);
    return { season, listsSeason: listed[season] ?? false };
  };
  return { loadSnapshot, loaded };
}

// Mid-December, Eastern, long after the Finals.
const DECEMBER = Date.parse("2026-12-14T17:00:00Z");

test("the next season is current once ESPN lists its games, even before the new year", async () => {
  const { loadSnapshot, loaded } = createLoader({ 2026: true, 2027: true });
  assert.equal((await loadCurrentSnapshot(loadSnapshot, DECEMBER)).season, 2027);
  assert.deepEqual(loaded, [2027]);
});

test("until ESPN lists the next season's games, the season just played is current", async () => {
  const { loadSnapshot, loaded } = createLoader({ 2026: true });
  assert.equal((await loadCurrentSnapshot(loadSnapshot, DECEMBER)).season, 2026);
  assert.deepEqual(loaded, [2027, 2026]);
});

test("the year starts on its Eastern day", async () => {
  const { loadSnapshot, loaded } = createLoader({ 2026: true, 2027: true });
  await loadCurrentSnapshot(loadSnapshot, Date.parse("2027-01-01T03:00Z"));
  assert.deepEqual(loaded, [2027]);
  const newYear = createLoader({ 2027: true, 2028: false });
  await loadCurrentSnapshot(newYear.loadSnapshot, Date.parse("2027-01-01T06:00Z"));
  assert.deepEqual(newYear.loaded, [2028, 2027]);
});

test("with no season listed, the error says why ESPN's reads failed", async () => {
  /** @param {number} season */
  const loadSnapshot = async (season) => ({
    season,
    listsSeason: false,
    failures: { months: `ESPN answered ${season === 2027 ? 503 : 500}` },
  });
  await assert.rejects(
    loadCurrentSnapshot(loadSnapshot, DECEMBER),
    /2027, months: ESPN answered 503; 2026, months: ESPN answered 500; 2025, months: ESPN answered 500$/,
  );
});

test("the status names each read ESPN didn't answer, in the order of its reads", () => {
  assert.deepEqual(
    describeSnapshotStatus({
      missing: ["standings"],
      failures: { leagueStandings: "ESPN answered 503", months: "ESPN answered 500" },
    }),
    {
      error: "wnba_feeds_missing",
      detail: "standings",
      reasons: "months: ESPN answered 500; leagueStandings: ESPN answered 503",
    },
  );
  assert.deepEqual(describeSnapshotStatus({ missing: [], failures: {} }), {
    error: "",
    detail: "",
    reasons: "",
  });
});
