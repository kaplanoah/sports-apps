import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { SCHEDULE_EDITION } from "../page/js/snapshot.js";
import { sortInScheduleOrder } from "../page/js/schedule-order.js";
import * as MLBSnapshot from "../worker/src/adapters/mlb.js";
import { OFF_DAY_CHECK_MS } from "#shared/poll-schedule.js";
import { composeLog, createReading, sortParts } from "../worker/src/readings.js";
import { createDocs } from "../../../tests/job-context.js";
import {
  loadCurrentSnapshot,
  saveSnapshot,
  ensureScheduleRevision,
  readScheduleRevision,
  hasCurrentSchedule,
  savePastSeason,
} from "../worker/src/season-updater.js";
import { testSeasonUpdater } from "../../../tests/season-updater-contract.js";
import { SeasonStore } from "../worker/src/store.js";
import {
  createDurableObjectContext,
  fireNextAlarm,
} from "../../../tests/durable-object-context.js";

const EVENING = JSON.parse(
  readFileSync(`${import.meta.dirname}/fixtures/2026-09-24-evening.json`, "utf8"),
);
const NOW = Date.parse(EVENING.now);
const SNAPSHOT = MLBSnapshot.buildSnapshot(EVENING.responses, { season: 2026, now: NOW });
const TODAY = SNAPSHOT.slate.today.date;

testSeasonUpdater({
  snapshot: SNAPSHOT,
  saveSnapshot,
  omitStandings: (snapshot) => ({ ...snapshot, standings: null }),
  advanceStandings: (snapshot) => ({
    ...snapshot,
    standings: {
      ...snapshot.standings,
      divisions: Object.fromEntries(
        Object.entries(snapshot.standings.divisions).map(([division, rows]) => [
          division,
          rows.map((row, index) => (index === 0 ? { ...row, w: row.w + 1 } : row)),
        ]),
      ),
    },
  }),
});

function createUpdatingStore({ stored = {}, snapshot = SNAPSHOT, now = NOW } = {}) {
  const context = createDurableObjectContext();
  for (const [key, data] of Object.entries(stored)) context.stored.set(key, data);
  const harness = { snapshot, failure: null, requestedSeasons: [] };
  const loadSnapshot = async (season) => {
    harness.requestedSeasons.push(season);
    if (harness.failure) throw harness.failure;
    return structuredClone(harness.snapshot);
  };
  const sent = [];
  // The background jobs' statuses, which no page watches, aren't what these tests follow.
  const isJobStatus = (path) => path.endsWith("/status") && path !== "live/status";
  context.ctx.acceptWebSocket({
    send: (message) => {
      const parsed = JSON.parse(message);
      if (!isJobStatus(parsed.path)) sent.push(parsed);
    },
  });
  const clock = { now };
  // MLB, whose pitchers the store also keeps, isn't what these tests follow.
  const fetchImpl = async () => new Response(null, { status: 404 });
  const store = new SeasonStore(
    context.ctx,
    {},
    { createLoadSnapshot: () => loadSnapshot, now: () => clock.now, fetchImpl },
  );
  return { store, context, clock, harness, sent, read: (key) => context.stored.get(key) ?? null };
}

test("the first request starts the updates, and later ones leave the alarm alone", async () => {
  const { store, context } = createUpdatingStore();
  assert.equal(context.alarm.at, null);
  await store.fetch(new Request("https://store/store/seasons/2026"));
  assert.equal(context.alarm.at, NOW);

  context.alarm.at = NOW + 5000;
  await store.fetch(new Request("https://store/store/seasons/2026"));
  assert.equal(context.alarm.at, NOW + 5000);
});

test("an update saves the whole season in its record, and a reading, and tells open pages", async () => {
  const { store, context, sent, read } = createUpdatingStore();
  await store.alarm();

  const season = read("seasons/2026");
  assert.deepEqual(season, {
    year: 2026,
    version: SNAPSHOT.version,
    updatedAt: SNAPSHOT.asOf,
    teams: SNAPSHOT.teams,
    series: SNAPSHOT.series,
    projected: SNAPSHOT.projected,
    standings: SNAPSHOT.standings,
    slate: SNAPSHOT.slate,
    log: [],
  });
  assert.deepEqual(read(`readings-2026/${TODAY}-01`).start, createReading(SNAPSHOT));
  assert.deepEqual(read("live/status"), {
    error: "",
    detail: "",
    write: "",
    at: new Date(NOW).toISOString(),
  });
  assert.deepEqual(
    sent.map((message) => message.path),
    [`readings-2026/${TODAY}-01`, "seasons/2026", "live/current", "live/status"],
  );
  // A game is in the 9th inning, so the next update is fifteen seconds out.
  assert.equal(context.alarm.at, NOW + MLBSnapshot.POLL_CLOSING_MS);
});

test("an update writes nothing when nothing changed", async () => {
  const { store, sent, context, clock } = createUpdatingStore();
  await store.alarm();

  sent.length = 0;
  await fireNextAlarm(store, context, clock);
  assert.deepEqual(sent, []);
});

test("the season's record is all the Worker saves for the page, and only when more than its time changed", async () => {
  const { store, harness, sent, read, context, clock } = createUpdatingStore();
  await store.alarm();
  assert.equal(read("live/2026"), null);
  assert.equal(read("standings/2026"), null);

  sent.length = 0;
  harness.snapshot = { ...SNAPSHOT, asOf: "2026-09-25T00:45:13.489Z" };
  await fireNextAlarm(store, context, clock);
  assert.deepEqual(sent, []);

  harness.snapshot = { ...SNAPSHOT, missing: ["wildCardRank"] };
  await fireNextAlarm(store, context, clock);
  assert.deepEqual(
    sent.map((message) => message.path),
    ["live/status"],
  );
});

test("a read without the standings or the day's games leaves them in the record as they were", async () => {
  const { store, harness, read, context, clock } = createUpdatingStore();
  await store.alarm();
  const saved = read("seasons/2026");

  const later = "2026-09-25T00:45:13.489Z";
  harness.snapshot = { ...SNAPSHOT, asOf: later, standings: null, slate: null };
  await fireNextAlarm(store, context, clock);

  assert.deepEqual(read("seasons/2026"), saved);
});

test("a read whose standings lack a club leaves every club's saved row in the record", async () => {
  const { store, harness, read, context, clock } = createUpdatingStore();
  await store.alarm();
  const saved = read("seasons/2026");

  const responses = structuredClone(EVENING.responses);
  responses.standings.records[0].teamRecords.pop();
  harness.snapshot = MLBSnapshot.buildSnapshot(responses, { season: 2026, now: NOW });
  await fireNextAlarm(store, context, clock);

  const clubCount = (record) => Object.values(record.standings.divisions).flat().length;
  assert.equal(clubCount(saved), 30);
  assert.equal(clubCount(read("seasons/2026")), 30);
});

test("the record's updates are what the readings rebuild, so rebuilding them again changes nothing", async () => {
  const { store, harness, read, context, clock } = createUpdatingStore();
  await store.alarm();
  const { PHI, ...teams } = SNAPSHOT.teams;
  harness.snapshot = { ...SNAPSHOT, teams: { ...teams, NYM: { ...PHI, w: 83, l: 76 } } };
  await fireNextAlarm(store, context, clock);

  const { log } = read("seasons/2026");
  const parts = sortParts([read(`readings-2026/${TODAY}-01`)]);
  assert.ok(log.some((entry) => entry.kind === "field" && entry.in === "NYM"));
  assert.deepEqual(composeLog(log, parts), log);
});

test("a change in the field is saved as a new change in today's reading", async () => {
  const { store, harness, read, context, clock } = createUpdatingStore();
  await store.alarm();
  const { PHI, ...teams } = SNAPSHOT.teams;
  harness.snapshot = { ...SNAPSHOT, teams: { ...teams, NYM: { ...PHI, w: 83, l: 76 } } };
  await fireNextAlarm(store, context, clock);

  assert.equal(read(`readings-2026/${TODAY}-01`).changes.length, 1);
  assert.ok("NYM" in read("seasons/2026").teams);
  assert.ok(!("PHI" in read("seasons/2026").teams));
});

test("standings MLB sent empty leave the saved field, standings, and readings alone", async () => {
  const responses = structuredClone(EVENING.responses);
  responses.standings.records = [];
  const empty = MLBSnapshot.buildSnapshot(responses, { season: 2026, now: NOW });
  const { store, harness, read, context, clock } = createUpdatingStore();
  await store.alarm();
  const saved = read("seasons/2026");
  harness.snapshot = empty;
  await fireNextAlarm(store, context, clock);

  assert.deepEqual(read("seasons/2026"), saved);
  assert.deepEqual(read(`readings-2026/${TODAY}-01`).changes, []);
});

test("readings older than two weeks go, and their updates stay in the saved log", async () => {
  const reading = createReading(SNAPSHOT);
  const oldStart = {
    ...reading,
    at: "2026-09-01T20:00:00Z",
    rows: { ...reading.rows, BAL: { ...reading.rows.BAL, wce: "1" } },
    games: {},
  };
  const elimination = { at: "2026-09-01T23:00:00Z", rows: { BAL: { wce: reading.rows.BAL.wce } } };
  const lastStart = { ...reading, at: elimination.at, games: {} };
  const { store, read } = createUpdatingStore({
    stored: {
      "readings-2026/2026-09-01-01": {
        id: "2026-09-01-01",
        day: "2026-09-01",
        number: 1,
        start: oldStart,
        changes: [elimination],
      },
      "readings-2026/2026-09-20-01": {
        id: "2026-09-20-01",
        day: "2026-09-20",
        number: 1,
        start: lastStart,
        changes: [],
      },
    },
  });
  await store.alarm();

  assert.equal(read("readings-2026/2026-09-01-01"), null);
  assert.notEqual(read("readings-2026/2026-09-20-01"), null);
  assert.deepEqual(
    read("seasons/2026").log.map((entry) => [entry.kind, entry.team, entry.at]),
    [["elim", "BAL", "2026-09-01T23:00:00Z"]],
  );
});

test("when MLB can't be read, the status says why and the retries back off", async () => {
  const { store, context, harness, read, clock } = createUpdatingStore();
  harness.failure = new Error("MLB Stats API answered 503 for /api/v1/standings");
  await store.alarm();

  assert.equal(read("seasons/2026"), null);
  assert.deepEqual(read("live/status"), {
    error: "upstream_error",
    detail: "MLB Stats API answered 503 for /api/v1/standings",
    write: "",
    at: new Date(NOW).toISOString(),
  });
  assert.equal(context.alarm.at, NOW + 30e3);
  await fireNextAlarm(store, context, clock);
  assert.equal(context.alarm.at, clock.now + 60e3);

  harness.failure = null;
  await fireNextAlarm(store, context, clock);
  assert.equal(read("live/status").error, "");
  assert.equal(context.alarm.at, clock.now + MLBSnapshot.POLL_CLOSING_MS);
});

test("the status names the fields MLB stopped sending", async () => {
  const { store, read } = createUpdatingStore({ snapshot: { ...SNAPSHOT, missing: ["gb"] } });
  await store.alarm();
  assert.deepEqual(read("live/status"), {
    error: "mlb_fields_missing",
    detail: "gb",
    write: "",
    at: new Date(NOW).toISOString(),
  });
});

test("with no games to follow, the next update is a day out", async () => {
  const { store, context } = createUpdatingStore({ snapshot: { ...SNAPSHOT, slate: null } });
  await store.alarm();
  assert.equal(context.stored.get("poll:schedule").dueAt, NOW + OFF_DAY_CHECK_MS);
});

const SEASON_GAMES = JSON.parse(
  readFileSync(`${import.meta.dirname}/fixtures/2026-10-09-season.json`, "utf8"),
);
const SEASON_NOW = Date.parse(SEASON_GAMES.now);
const WHOLE_SEASON = MLBSnapshot.buildSnapshot(SEASON_GAMES.responses, {
  season: 2026,
  now: SEASON_NOW,
});

const FINAL_2025 = JSON.parse(
  readFileSync(`${import.meta.dirname}/fixtures/2025-final.json`, "utf8"),
);
const FINISHED_2025 = MLBSnapshot.buildSnapshot(FINAL_2025.responses, {
  season: 2025,
  now: Date.parse(FINAL_2025.now),
});
// A season with its champion crowned, whatever year it's named.
const buildFinishedSeason = (season) => ({ ...FINISHED_2025, season, listsSeason: true });

function createSeasonLoader(snapshots) {
  const requested = [];
  const loadSnapshot = async (season) => {
    requested.push(season);
    return snapshots[season];
  };
  return { requested, loadSnapshot };
}

test("a next season's schedule out in the summer waits for the World Series before it", async () => {
  const { requested, loadSnapshot } = createSeasonLoader({
    2026: WHOLE_SEASON,
    2027: { season: 2027, listsSeason: true },
  });
  const current = await loadCurrentSnapshot(loadSnapshot, NOW);
  assert.equal(current.season, 2026);
  assert.deepEqual(requested, [2026]);
});

test("once the World Series is won, the next season is current as soon as its schedule is out", async () => {
  const november = Date.parse("2026-11-10T17:00:00Z");
  const { requested, loadSnapshot } = createSeasonLoader({
    2026: buildFinishedSeason(2026),
    2027: { season: 2027, listsSeason: true },
  });
  const current = await loadCurrentSnapshot(loadSnapshot, november);
  assert.equal(current.season, 2027);
  assert.deepEqual(requested, [2026, 2027]);
});

test("a season stays current through the day after its World Series ends", async () => {
  const { loadSnapshot } = createSeasonLoader({
    2025: { ...FINISHED_2025, listsSeason: true },
    2026: { season: 2026, listsSeason: true },
  });
  const readCurrentSeason = async (at) =>
    (await loadCurrentSnapshot(loadSnapshot, Date.parse(at))).season;
  assert.equal(await readCurrentSeason("2025-11-02T04:30:00Z"), 2025, "the night it ends");
  assert.equal(await readCurrentSeason("2025-11-04T04:59:00Z"), 2025, "the day after");
  assert.equal(await readCurrentSeason("2025-11-04T05:00:00Z"), 2026, "the next day");
});

test("a World Series won at a time MLB doesn't give leaves its season current", async () => {
  const november = Date.parse("2026-11-10T17:00:00Z");
  const finished = buildFinishedSeason(2026);
  const log = finished.log.map((entry) =>
    entry.kind === "clinch" && entry.series === "WS" ? { ...entry, at: null } : entry,
  );
  const { loadSnapshot } = createSeasonLoader({
    2026: { ...finished, log },
    2027: { season: 2027, listsSeason: true },
  });
  assert.equal((await loadCurrentSnapshot(loadSnapshot, november)).season, 2026);
});

test("a season over stays current while the next one's schedule isn't out", async () => {
  const november = Date.parse("2026-11-10T17:00:00Z");
  const { loadSnapshot } = createSeasonLoader({
    2026: buildFinishedSeason(2026),
    2027: { season: 2027, listsSeason: false },
  });
  assert.equal((await loadCurrentSnapshot(loadSnapshot, november)).season, 2026);
});

test("in the new year, a season whose schedule isn't out leaves the one before current", async () => {
  const january = Date.parse("2027-01-10T17:00:00Z");
  const { requested, loadSnapshot } = createSeasonLoader({
    2026: buildFinishedSeason(2026),
    2027: { season: 2027, listsSeason: false },
  });
  assert.equal((await loadCurrentSnapshot(loadSnapshot, january)).season, 2026);
  assert.deepEqual(requested, [2027, 2026]);
});

// On an off day the store's own jobs come due before its next update.
async function updateSeasonAgain(store, context, clock) {
  clock.now = context.stored.get("poll:schedule").dueAt;
  await store.alarm();
}

test("each month of the season's games is saved apart from its record, and only a month whose games changed is saved again", async () => {
  const { store, harness, sent, read, context, clock } = createUpdatingStore({
    snapshot: WHOLE_SEASON,
    now: SEASON_NOW,
  });
  await store.alarm();
  assert.deepEqual(read("schedules-2026/2026-07"), {
    version: WHOLE_SEASON.version,
    edition: SCHEDULE_EDITION,
    year: 2026,
    month: "2026-07",
    games: WHOLE_SEASON.schedule["2026-07"],
    updatedAt: WHOLE_SEASON.asOf,
  });
  assert.equal(read("seasons/2026").schedule, undefined);

  sent.length = 0;
  const october = WHOLE_SEASON.schedule["2026-10"].map((game) =>
    game.id === "849831" ? { ...game, state: "final", score: [2, 5] } : game,
  );
  harness.snapshot = {
    ...WHOLE_SEASON,
    asOf: "2026-10-10T23:40:00.000Z",
    schedule: { ...WHOLE_SEASON.schedule, "2026-10": october },
  };
  await updateSeasonAgain(store, context, clock);
  assert.deepEqual(
    sent.map((message) => message.path),
    ["schedule-revisions/2026", "schedules-2026/2026-10", "schedule-revisions/2026"],
  );
  assert.deepEqual(read("schedules-2026/2026-10").games, october);
});

test("a month whose every game MLB dropped goes, and tells open pages", async () => {
  const { store, harness, sent, read, context, clock } = createUpdatingStore({
    snapshot: WHOLE_SEASON,
    now: SEASON_NOW,
  });
  await store.alarm();
  assert.ok(read("schedules-2026/2026-10"));

  sent.length = 0;
  const schedule = Object.fromEntries(
    Object.entries(WHOLE_SEASON.schedule).filter(([month]) => month !== "2026-10"),
  );
  harness.snapshot = { ...WHOLE_SEASON, asOf: "2026-10-10T23:40:00.000Z", schedule };
  await updateSeasonAgain(store, context, clock);
  assert.equal(read("schedules-2026/2026-10"), null);
  assert.deepEqual(
    sent.map((message) => message.path),
    ["schedule-revisions/2026", "schedules-2026/2026-10", "schedule-revisions/2026"],
  );
});

/**
 * The ids of each month's games the store keeps, by its month.
 * @param {(key: string) => any} read
 */
const readMonths = (read) =>
  Object.fromEntries(
    Object.keys(WHOLE_SEASON.schedule).map((month) => [
      month,
      read(`schedules-2026/${month}`)?.games.map((/** @type {any} */ game) => game.id),
    ]),
  );

for (const feed of ["seasonGames", "postseason"])
  test(`a ${feed} read MLB answers with no games keeps every game in its month`, async () => {
    const { store, harness, read, context, clock } = createUpdatingStore({
      snapshot: WHOLE_SEASON,
      now: SEASON_NOW,
    });
    await store.alarm();
    const months = readMonths(read);
    assert.ok(Object.values(months).every(Boolean));

    const responses = { ...SEASON_GAMES.responses, [feed]: { dates: [] } };
    harness.snapshot = MLBSnapshot.buildSnapshot(responses, { season: 2026, now: SEASON_NOW });
    await updateSeasonAgain(store, context, clock);
    assert.deepEqual(readMonths(read), months);
  });

test("a read without the standings during the playoffs leaves the playoff games' months and each club's last and next games as they were", async () => {
  const { store, harness, read, context, clock } = createUpdatingStore({
    snapshot: WHOLE_SEASON,
    now: SEASON_NOW,
  });
  await store.alarm();
  const october = read("schedules-2026/2026-10");
  const september = read("schedules-2026/2026-09");
  assert.ok(september.games.some((game) => game.postseason));
  const { previous, next } = read("seasons/2026").slate;
  assert.ok(next.some((game) => game.postseason));

  const responses = { ...SEASON_GAMES.responses, standings: null };
  harness.snapshot = MLBSnapshot.buildSnapshot(responses, { season: 2026, now: SEASON_NOW });
  await updateSeasonAgain(store, context, clock);
  assert.deepEqual(read("schedules-2026/2026-10"), october);
  assert.deepEqual(read("schedules-2026/2026-09"), september);
  const slate = read("seasons/2026").slate;
  assert.deepEqual([slate.previous, slate.next], [previous, next]);
});

test("a read without the standings on the next day keeps each club's last and next games only where they still come before or after it, and the day before's finals among the last", async () => {
  const { store, harness, read, context, clock } = createUpdatingStore();
  await store.alarm();
  const saved = read("seasons/2026").slate;
  const nextDay = NOW + 24 * 60 * 60 * 1000;
  const responses = { ...EVENING.responses, standings: null };
  harness.snapshot = MLBSnapshot.buildSnapshot(responses, { season: 2026, now: nextDay });
  const today = harness.snapshot.slate.today.date;
  assert.ok(saved.next.some((game) => game.date === today));
  const dayBefore = saved.today.games
    .filter((game) => game.state === "final")
    .map((game) => ({ date: saved.today.date, ...game }));
  assert.ok(dayBefore.length > 0);
  await updateSeasonAgain(store, context, clock);

  const slate = read("seasons/2026").slate;
  assert.equal(slate.today.date, today);
  assert.deepEqual(
    slate.next,
    saved.next.filter((game) => game.date > today),
  );
  assert.ok(slate.previous.every((game) => game.date < today));
  for (const game of dayBefore)
    assert.ok(slate.previous.some((kept) => isDeepStrictEqual(kept, game)));
  assert.deepEqual(slate.previous, sortInScheduleOrder(slate.previous));
});

test("a read without the season's whole schedule keeps each club's season's games as the record has them", async () => {
  const { store, harness, read, context, clock } = createUpdatingStore({
    snapshot: WHOLE_SEASON,
    now: SEASON_NOW,
  });
  await store.alarm();
  const responses = { ...SEASON_GAMES.responses, seasonGames: null };
  harness.snapshot = MLBSnapshot.buildSnapshot(responses, { season: 2026, now: SEASON_NOW });
  const yankees = (standings) => standings.divisions["AL East"].find((row) => row.id === "NYY");
  assert.equal(yankees(harness.snapshot.standings).scheduled, undefined);
  await updateSeasonAgain(store, context, clock);

  assert.equal(yankees(read("seasons/2026").standings).scheduled, 161);
  assert.deepEqual(read("seasons/2026").standings, WHOLE_SEASON.standings);
});

test("a read without the season's whole schedule leaves its months as they were", async () => {
  const { store, harness, read, context, clock } = createUpdatingStore({
    snapshot: WHOLE_SEASON,
    now: SEASON_NOW,
  });
  await store.alarm();
  const saved = read("schedules-2026/2026-10");

  harness.snapshot = { ...WHOLE_SEASON, asOf: "2026-10-10T23:40:00.000Z", schedule: null };
  await updateSeasonAgain(store, context, clock);
  assert.deepEqual(read("schedules-2026/2026-10"), saved);
});

test("a schedule revision changes only after its complete publication changes the game set", async () => {
  const docs = createDocs();
  assert.equal(await ensureScheduleRevision(docs, 2026), null);
  const schedule = { "2026-09": SNAPSHOT.slate.today.games };
  const snapshot = { ...SNAPSHOT, schedule, missing: [] };
  await savePastSeason(docs, snapshot);
  const first = await ensureScheduleRevision(docs, 2026);
  assert.ok(first);
  await savePastSeason(docs, snapshot);
  assert.equal(await ensureScheduleRevision(docs, 2026), first);
  await savePastSeason(docs, {
    ...snapshot,
    schedule: {
      "2026-09": [...schedule["2026-09"], { ...schedule["2026-09"][0], id: "another-game" }],
    },
  });
  assert.notEqual(await ensureScheduleRevision(docs, 2026), first);
});

test("read-only and ensuring schedule revision readers share the marker validity rule", async () => {
  for (const change of [
    { isWhole: 1 },
    { revision: -1 },
    { revision: "1" },
    { revision: Number.NaN },
    { edition: "obsolete" },
  ]) {
    const docs = createDocs({
      "schedule-revisions/2026": {
        edition: SCHEDULE_EDITION,
        revision: 1,
        isWhole: true,
        ...change,
      },
    });
    assert.equal(await readScheduleRevision(docs, 2026), null);
    assert.equal(await ensureScheduleRevision(docs, 2026), null);
    assert.equal(docs.writes.length, 0);
  }
});

test("an interrupted schedule publication stays incomplete until the writer repairs it", async () => {
  const docs = createDocs();
  const snapshot = {
    ...SNAPSHOT,
    schedule: { "2026-09": SNAPSHOT.slate.today.games },
    missing: [],
  };
  await savePastSeason(docs, snapshot);
  const originalWrite = docs.write;
  docs.write = async (key, document) => {
    if (key.startsWith("schedules-2026/")) throw new Error("Storage unavailable");
    await originalWrite(key, document);
  };
  const changed = {
    ...snapshot,
    schedule: {
      "2026-09": [
        ...snapshot.schedule["2026-09"],
        { ...snapshot.schedule["2026-09"][0], id: "another-game" },
      ],
    },
  };
  await assert.rejects(savePastSeason(docs, changed), /Storage unavailable/);
  assert.equal(await ensureScheduleRevision(docs, 2026), null);
  assert.equal(await hasCurrentSchedule(docs, 2026), false);
  docs.write = originalWrite;
  await savePastSeason(docs, changed);
  assert.ok(await ensureScheduleRevision(docs, 2026));
});
