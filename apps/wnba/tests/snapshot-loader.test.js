import test from "node:test";
import assert from "node:assert/strict";
import { createDurableObjectContext } from "../../../tests/durable-object-context.js";
import { ESPN_VENDOR } from "../../../shared/worker/espn-adapter.js";
import { createIdentityLookup } from "../../../shared/worker/identity.js";
import { listSeasonMonths, wnba } from "../worker/src/espn-season.js";
import { createSnapshotLoader } from "../worker/src/snapshot.js";
import { SEASON, createFakeEspn, createMonth } from "./espn-fake.js";

// The day after the Finals opener, Eastern.
const DURING_FINALS = Date.parse("2026-10-18T16:00Z");
// Long after the 2026 Finals, once ESPN may list the next season's games.
const DECEMBER = Date.parse("2026-12-20T16:00Z");

/** @param {any} storage */
const createLookup = (storage) =>
  createIdentityLookup(storage, "wnba", { readNativeVendor: async () => ESPN_VENDOR });

/**
 * @param {ReturnType<typeof createFakeEspn>} espn
 * @param {number} now
 * @param {object} [options]
 * @param {any} [options.storage] the Durable Object's storage, which the store's identities share
 */
function createLoader(espn, now, { storage = createDurableObjectContext().ctx.storage } = {}) {
  return wnba.createSnapshotLoader({
    fetchImpl: espn.fetchImpl,
    now: () => now,
    storage,
    identityLookup: createLookup(storage),
  });
}

/** @param {ReturnType<typeof createFakeEspn>} espn */
const listOtherRequests = (espn) =>
  espn.requests.filter((request) => !request.startsWith("month ")).toSorted();

test("a season ESPN doesn't list yet reads only its months, April to October, and names no games", async () => {
  const espn = createFakeEspn({ months: {} });
  const snapshot = await createLoader(espn, DECEMBER).loadSnapshot(2027);
  assert.equal(snapshot.listsSeason, false);
  assert.deepEqual(snapshot.schedule, []);
  assert.deepEqual(snapshot.missing, []);
  assert.deepEqual(espn.requests.toSorted(), [
    "month 202704",
    "month 202705",
    "month 202706",
    "month 202707",
    "month 202708",
    "month 202709",
    "month 202710",
  ]);
});

test("a season under way reads yesterday's and today's scoreboards, and both standings tables", async () => {
  const espn = createFakeEspn();
  const snapshot = await createLoader(espn, DURING_FINALS).loadSnapshot(2026);
  assert.equal(snapshot.listsSeason, true);
  assert.deepEqual(snapshot.missing, []);
  assert.deepEqual(snapshot.failures, {});
  assert.equal(snapshot.standings.length, 15);
  assert.deepEqual(listOtherRequests(espn), [
    "day 20261017",
    "day 20261018",
    "league-standings 2026",
    "standings 2026",
  ]);
});

test("the season's playoffs are seeded league-wide, its first place facing its eighth", async () => {
  const snapshot = await createLoader(createFakeEspn(), DURING_FINALS).loadSnapshot(2026);
  const [opener] = snapshot.series;
  assert.equal(opener.id, "1-0");
  assert.deepEqual(
    [opener.top.team, opener.top.seed, opener.bottom.team, opener.bottom.seed],
    ["MIN", 1, "NYL", 8],
  );
  assert.deepEqual(snapshot.series.map((/** @type {any} */ series) => series.id).toSorted(), [
    "1-0",
    "1-1",
    "1-2",
    "1-3",
    "2-0",
    "2-1",
    "3-0",
  ]);
  assert.equal(snapshot.series.at(-1).winner, "GSV");
});

test("the All-Star Game is in the season's schedule, between its captains' teams", async () => {
  const snapshot = await createLoader(createFakeEspn(), DURING_FINALS).loadSnapshot(2026);
  const allStar = snapshot.schedule.filter((/** @type {any} */ game) => game.allStar);
  assert.deepEqual(
    allStar.map((/** @type {any} */ game) => game.allStar),
    [{ away: "Spoon", home: "Coop" }],
  );
});

for (const table of ["standings", "league-standings"]) {
  test(`standings without ESPN's ${table} table are missing, and say why`, async () => {
    const espn = createFakeEspn();
    espn.failing.add(table);
    const snapshot = await createLoader(espn, DURING_FINALS).loadSnapshot(2026);
    assert.deepEqual(snapshot.standings, []);
    assert.deepEqual(snapshot.missing, ["standings"]);
    const failure = table === "standings" ? "standings" : "leagueStandings";
    assert.match(snapshot.failures[failure], /503/);
  });
}

test("a season none of whose games has started asks for no standings, and misses none", async () => {
  const espn = createFakeEspn({
    months: { 202705: createMonth("401900001", "2027-05-15T23:30Z") },
  });
  const snapshot = await createLoader(espn, DECEMBER).loadSnapshot(2027);
  assert.equal(snapshot.listsSeason, true);
  assert.deepEqual(snapshot.missing, []);
  assert.ok(espn.requests.every((request) => !request.includes("standings")));
});

test("once ESPN lists the next season's games, it's current, before the new year", async () => {
  const months = { ...SEASON.months, 202705: createMonth("401900001", "2027-05-15T23:30Z") };
  const loader = createLoader(createFakeEspn({ months }), DECEMBER);
  const snapshot = await wnba.loadCurrentSnapshot(loader.loadSnapshot, DECEMBER);
  assert.equal(snapshot.season, 2027);
  assert.equal(snapshot.listsSeason, true);
});

test("until ESPN lists the next season's games, the season just played stays current", async () => {
  const loader = createLoader(createFakeEspn(), DECEMBER);
  const snapshot = await wnba.loadCurrentSnapshot(loader.loadSnapshot, DECEMBER);
  assert.equal(snapshot.season, 2026);
});

test("a season whose months ESPN doesn't answer for leaves the season before current", async () => {
  const espn = createFakeEspn();
  for (const month of listSeasonMonths(2027)) espn.failing.add(`month ${month}`);
  const loader = createLoader(espn, DECEMBER);
  const snapshot = await wnba.loadCurrentSnapshot(loader.loadSnapshot, DECEMBER);
  assert.equal(snapshot.season, 2026);
});

test("loaders sharing the store's identities name each game alike, even loading at once", async () => {
  const { storage } = createDurableObjectContext().ctx;
  const [first, second] = await Promise.all(
    [createFakeEspn(), createFakeEspn()].map((espn) =>
      createLoader(espn, DURING_FINALS, { storage }).loadSnapshot(2026),
    ),
  );
  const ids = first.schedule.map((/** @type {any} */ game) => game.id);
  assert.equal(new Set(ids).size, ids.length);
  assert.deepEqual(
    second.schedule.map((/** @type {any} */ game) => game.id),
    ids,
  );
});

test("a loader without the store's identities can't name the season's games", async () => {
  const loader = wnba.createSnapshotLoader({
    fetchImpl: createFakeEspn().fetchImpl,
    now: () => DURING_FINALS,
  });
  await assert.rejects(loader.loadSnapshot(2026), /identities/);
});

test("the Worker's read lists each upcoming game's two teams' finished meetings", async () => {
  const espn = createFakeEspn({
    months: {
      202706: createMonth("401900001", "2027-06-01T23:30Z", { score: ["80", "70"] }),
      202707: createMonth("401900002", "2027-07-01T23:30Z"),
    },
  });
  const { storage } = createDurableObjectContext().ctx;
  const loader = createSnapshotLoader({
    fetchImpl: espn.fetchImpl,
    now: () => Date.parse("2027-06-15T16:00Z"),
    storage,
    identityLookup: createLookup(storage),
  });
  const snapshot = await loader.loadSnapshot(2027);
  const [upcoming] = snapshot.nearestGames.filter(
    (/** @type {any} */ game) => game.state === "pre",
  );
  assert.deepEqual(
    snapshot.meetings.map((/** @type {any} */ pair) => pair.teams),
    [[upcoming.away.team, upcoming.home.team].sort()],
  );
  assert.equal(snapshot.meetings[0].meetings.length, 1);
});

/**
 * The Worker's read, as of each time `clock.now` is set to.
 * @param {ReturnType<typeof createFakeEspn>} espn
 * @param {{ now: number }} clock
 */
function createWorkerLoader(espn, clock) {
  const { storage } = createDurableObjectContext().ctx;
  return createSnapshotLoader({
    fetchImpl: espn.fetchImpl,
    now: () => clock.now,
    storage,
    identityLookup: createLookup(storage),
  });
}

/**
 * Sets a month's one game under way in its fourth quarter, or final.
 * @param {any} month
 * @param {"in" | "post"} state
 */
function setGameState(month, state) {
  const competition = month.events[0].competitions[0];
  competition.status = {
    period: 4,
    displayClock: state === "in" ? "1:12" : "0.0",
    type: {
      state,
      completed: state === "post",
      shortDetail: state === "in" ? "1:12 - 4th" : "Final",
    },
  };
  competition.competitors[0].score = "80";
  competition.competitors[1].score = "78";
}

test("a game seen under way and then final carries when it ended, from ESPN's summary of it", async () => {
  const start = "2027-06-01T23:30Z";
  const espn = createFakeEspn({ months: { 202706: createMonth("401900001", start) } });
  espn.summaries["401900001"] = {
    plays: [
      { type: { text: "End Period" }, wallclock: "2027-06-02T01:20:00Z" },
      { type: { text: "End Game" }, wallclock: "2027-06-02T01:31:07Z" },
    ],
  };
  const clock = { now: Date.parse("2027-06-02T01:25Z") };
  const loader = createWorkerLoader(espn, clock);
  setGameState(espn.months[202706], "in");
  const live = await loader.loadSnapshot(2027);
  assert.deepEqual(
    live.nearestGames.map((/** @type {any} */ game) => [game.state, game.end]),
    [["live", undefined]],
  );

  setGameState(espn.months[202706], "post");
  clock.now = Date.parse("2027-06-02T01:35Z");
  espn.requests.length = 0;
  const final = await loader.loadSnapshot(2027);
  assert.deepEqual(
    final.nearestGames.map((/** @type {any} */ game) => [game.state, game.end]),
    [["final", "2027-06-02T01:31:07Z"]],
  );
  assert.deepEqual(
    espn.requests.filter((request) => !/^(month|day|standings|league-standings) /.test(request)),
    ["summary 401900001"],
  );
});

test("reads moments apart share one trip to ESPN, but one to verify reads afresh", async () => {
  const espn = createFakeEspn();
  const clock = { now: DURING_FINALS };
  const loader = createWorkerLoader(espn, clock);
  await loader.loadSnapshot(2026);
  const read = espn.requests.length;
  clock.now += 4000;
  await loader.loadSnapshot(2026);
  assert.equal(espn.requests.length, read);
  await loader.loadSnapshot(2026, { verify: true });
  assert.ok(espn.requests.length > read);
  const verified = espn.requests.length;
  clock.now += 2000;
  await loader.loadSnapshot(2026);
  assert.ok(espn.requests.length > verified);
});
