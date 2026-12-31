import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import * as MLBSnapshot from "../worker/src/adapters/mlb.js";
import { createMemoryStorage } from "../../../shared/worker/feed-keeper.js";
import { createSnapshotLoader } from "../worker/src/snapshot.js";

const EVENING = JSON.parse(
  readFileSync(path.join(import.meta.dirname, "fixtures/2026-09-24-evening.json"), "utf8"),
);
const NOW = Date.parse(EVENING.now);
const SEASON_GAMES = JSON.parse(
  readFileSync(path.join(import.meta.dirname, "fixtures/2026-10-09-season.json"), "utf8"),
).responses.seasonGames;
const RESPONSES = { ...EVENING.responses, seasonGames: SEASON_GAMES };
// The first evening of the playoffs, with games to remind of.
const PLAYOFFS = JSON.parse(
  readFileSync(path.join(import.meta.dirname, "fixtures/2026-10-07-evening.json"), "utf8"),
);

/** @param {string} url */
function nameRequest(url) {
  if (url.includes("/seasons/")) return "season";
  if (url.includes("/standings")) return "standings";
  if (url.includes("/postseason")) return "postseason";
  if (url.includes("/feed/live")) return "liveGame";
  return url.includes("gameType=") ? "seasonGames" : "schedule";
}

const LIVE_GAME_IDS = MLBSnapshot.listScheduleGames(RESPONSES.schedule)
  .filter((/** @type {any} */ game) => MLBSnapshot.readGameState(game.status) === "live")
  .map((/** @type {any} */ game) => String(game.gamePk));

// MLB's live feed for a game, saying what its schedule's copy says.
/** @param {string} url */
function answerLiveGame(url) {
  const id = /\/game\/(\d+)\//.exec(url)?.[1];
  const game = MLBSnapshot.listScheduleGames(RESPONSES.schedule).find(
    (/** @type {any} */ each) => String(each.gamePk) === id,
  );
  const teams = { away: { runs: game.teams.away.score }, home: { runs: game.teams.home.score } };
  return {
    gameData: { status: game.status },
    liveData: { linescore: { ...game.linescore, teams } },
  };
}

/** @param {{ status?: number, answers?: Record<string, any> }} [options] */
function createFakeMlb({ status = 200, answers = {} } = {}) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    const kind = nameRequest(url);
    const answer = kind === "liveGame" ? answerLiveGame(url) : (answers[kind] ?? RESPONSES[kind]);
    return new Response(JSON.stringify(answer), { status });
  };
  /** @param {string} kind */
  const countCalls = (kind) => calls.filter((call) => nameRequest(call.url) === kind).length;
  return { fetchImpl, calls, countCalls };
}

/** @param {Parameters<typeof createFakeMlb>[0]} [options] */
function createTestLoader(options = {}) {
  const mlb = createFakeMlb(options);
  let now = NOW;
  const loader = createSnapshotLoader({ fetchImpl: mlb.fetchImpl, now: () => now });
  return {
    mlb,
    loader,
    loadSnapshot: () => loader.loadSnapshot(2026),
    advanceClock: (milliseconds) => {
      now += milliseconds;
    },
  };
}

test("a malformed schedule game rejects its required read before it can replace the season", async () => {
  const schedule = structuredClone(RESPONSES.schedule);
  schedule.dates[0].games[0].linescore = { currentInning: "invalid" };
  const { loadSnapshot } = createTestLoader({ answers: { schedule } });
  await assert.rejects(loadSnapshot, /Invalid sports data at inning/);
});

/** @param {any} schedule */
const findFinal = (schedule) =>
  MLBSnapshot.listScheduleGames(schedule).find(
    (/** @type {any} */ game) => game.status.abstractGameState === "Final",
  );

test("a final the league lists without a score for each club is refused, so the record keeps the score it holds", async () => {
  for (const [away, home] of [
    [undefined, undefined],
    [4, undefined],
    [undefined, 3],
  ]) {
    const schedule = structuredClone(RESPONSES.schedule);
    const game = findFinal(schedule);
    game.teams.away.score = away;
    game.teams.home.score = home;
    const { loadSnapshot } = createTestLoader({ answers: { schedule } });
    await assert.rejects(loadSnapshot, /A final game lists no score for a club/);
  }
  for (const name of ["seasonGames", "postseason"]) {
    const answer = structuredClone(
      name === "seasonGames" ? RESPONSES.seasonGames : PLAYOFFS.responses.postseason,
    );
    delete findFinal(answer).teams.home.score;
    assert.throws(
      () => MLBSnapshot.validateFeedResponse(name, answer),
      /A final game lists no score for a club/,
    );
  }
});

test("a schedule that lists a day without its date is refused, and an empty or whole one is kept", () => {
  for (const name of ["seasonGames", "schedule", "postseason"]) {
    const answer = structuredClone(
      {
        seasonGames: RESPONSES.seasonGames,
        schedule: RESPONSES.schedule,
        postseason: PLAYOFFS.responses.postseason,
      }[name],
    );
    assert.equal(MLBSnapshot.validateFeedResponse(name, answer), answer);
    delete answer.dates.find((day) => day.games?.length).date;
    assert.throws(
      () => MLBSnapshot.validateFeedResponse(name, answer),
      /A schedule lists a day without its date/,
    );
  }
  const empty = { dates: [] };
  assert.equal(MLBSnapshot.validateFeedResponse("seasonGames", empty), empty);
});

test("a final's 0-0 or 0-3 score is kept, and a preseason final without one is let through", () => {
  for (const [away, home] of [
    [0, 0],
    [0, 3],
  ]) {
    const schedule = structuredClone(RESPONSES.schedule);
    const game = findFinal(schedule);
    game.teams.away.score = away;
    game.teams.home.score = home;
    assert.equal(MLBSnapshot.validateFeedResponse("schedule", schedule), schedule);
  }
  const schedule = structuredClone(RESPONSES.schedule);
  const game = findFinal(schedule);
  game.gameType = "S";
  delete game.teams.away.score;
  delete game.teams.home.score;
  assert.equal(MLBSnapshot.validateFeedResponse("schedule", schedule), schedule);
});

test("a final's live feed without runs for each club is refused, and one with only runs is kept", () => {
  const live = answerLiveGame(`/game/${LIVE_GAME_IDS[0]}/feed`);
  live.gameData.status = {
    abstractGameState: "Final",
    codedGameState: "F",
    detailedState: "Final",
  };
  assert.equal(MLBSnapshot.validateFeedResponse("liveGame", live), live);
  delete live.liveData.linescore.teams.home.runs;
  assert.throws(
    () => MLBSnapshot.validateFeedResponse("liveGame", live),
    /line score lists no totals/,
  );
});

test("a malformed live answer leaves the schedule's coherent game state and names the failed feed", async () => {
  const mlb = createFakeMlb();
  let liveReads = 0;
  const fetchImpl = (url, init) => {
    if (nameRequest(url) !== "liveGame") return mlb.fetchImpl(url, init);
    liveReads++;
    const answer = answerLiveGame(url);
    answer.liveData.linescore.currentInning = "invalid";
    return Promise.resolve(new Response(JSON.stringify(answer)));
  };
  const loader = createSnapshotLoader({ fetchImpl, now: () => NOW });
  const { failures, nextReadAt, ...snapshot } = await loader.loadSnapshot(2026);
  assert.equal(nextReadAt, undefined);
  assert.match(failures.liveGame, /Invalid sports data at inning/);
  assert.deepEqual(snapshot, MLBSnapshot.buildSnapshot(RESPONSES, { season: 2026, now: NOW }));
  assert.equal(liveReads, LIVE_GAME_IDS.length);
});

test("recorded season dates and starters reject malformed fields before slow-feed caching", () => {
  const season = structuredClone(RESPONSES.season);
  assert.equal(MLBSnapshot.validateFeedResponse("season", season), season);
  season.seasons[0].regularSeasonEndDate = "invalid";
  assert.throws(
    () => MLBSnapshot.validateFeedResponse("season", season),
    /Invalid sports data at regularSeasonEnd/,
  );
  const pitchers = structuredClone(PLAYOFFS.responses.pitchers);
  assert.equal(MLBSnapshot.validateFeedResponse("pitchers", pitchers), pitchers);
  pitchers.people[0].useLastName = 42;
  assert.throws(
    () => MLBSnapshot.validateFeedResponse("pitchers", pitchers),
    /Invalid sports data at 0.name/,
  );
});

test("a standings answer missing a club is refused so the last whole one is kept", () => {
  const standings = structuredClone(RESPONSES.standings);
  assert.equal(MLBSnapshot.validateFeedResponse("standings", standings), standings);
  const noRecords = { records: [] };
  assert.equal(MLBSnapshot.validateFeedResponse("standings", noRecords), noRecords);
  standings.records[0].teamRecords.pop();
  assert.throws(() => MLBSnapshot.validateFeedResponse("standings", standings), /every club once/);
});

test("the snapshot is built from MLB, with a timeout and a short edge cache", async () => {
  const { mlb, loadSnapshot } = createTestLoader();
  const snapshot = await loadSnapshot();
  const expected = MLBSnapshot.buildSnapshot(RESPONSES, { season: 2026, now: NOW });
  assert.deepEqual(snapshot, { ...expected, failures: {} });
  assert.equal(mlb.calls.length, 5 + LIVE_GAME_IDS.length);
  assert.equal(mlb.calls[0].init.cf.cacheTtl, 15);
  assert.ok(mlb.calls[0].init.signal);
});

test("each game being played is read from MLB's live feed, reused only moments, and one that doesn't answer keeps the schedule's copy", async () => {
  const { mlb, loadSnapshot } = createTestLoader();
  await loadSnapshot();
  const liveCalls = mlb.calls.filter((call) => nameRequest(call.url) === "liveGame");

  assert.equal(liveCalls.length, LIVE_GAME_IDS.length);
  assert.ok(LIVE_GAME_IDS.length > 0);
  assert.ok(liveCalls.every((call) => call.init.cf.cacheTtl === 5));

  const down = createFakeMlb();
  const fetchImpl = (/** @type {string} */ url, /** @type {any} */ init) =>
    nameRequest(url) === "liveGame"
      ? Promise.resolve(new Response("", { status: 503 }))
      : down.fetchImpl(url, init);
  const loader = createSnapshotLoader({ fetchImpl, now: () => NOW });
  const { failures, nextReadAt, ...snapshot } = await loader.loadSnapshot(2026);
  assert.equal(nextReadAt, undefined);
  const expected = MLBSnapshot.buildSnapshot(RESPONSES, { season: 2026, now: NOW });
  assert.deepEqual(snapshot, expected);
  assert.deepEqual(Object.keys(failures), ["liveGame"]);
  assert.match(
    failures.liveGame,
    /^MLB Stats API answered 503 for \/api\/v1\.1\/game\/\d+\/feed\/live$/,
  );
});

test("each feed that fails is named with why, by its path alone, and a feed that answers isn't", async () => {
  const mlb = createFakeMlb();
  const fetchImpl = (/** @type {string} */ url, /** @type {any} */ init) =>
    nameRequest(url) === "standings"
      ? Promise.resolve(new Response("", { status: 502 }))
      : mlb.fetchImpl(url, init);
  const loader = createSnapshotLoader({ fetchImpl, now: () => NOW });

  const snapshot = await loader.loadSnapshot(2026);

  assert.deepEqual(snapshot.failures, {
    standings: "MLB Stats API answered 502 for /api/v1/standings",
  });
});

const HOUR_MS = 60 * 60 * 1000;

// A fake MLB whose feeds named in `down` answer 502, counting their calls too.
function createFlakyMlb() {
  const mlb = createFakeMlb();
  /** @type {Set<string>} */
  const down = new Set();
  const fetchImpl = async (/** @type {string} */ url, /** @type {any} */ init) => {
    if (!down.has(nameRequest(url))) return mlb.fetchImpl(url, init);
    mlb.calls.push({ url, init });
    return new Response("", { status: 502 });
  };
  return { ...mlb, down, fetchImpl };
}

const STANDINGS_FAILURE = { standings: "MLB Stats API answered 502 for /api/v1/standings" };

test("a slow feed that answered and then fails is named with why, while its kept answer stands in", async () => {
  const mlb = createFlakyMlb();
  let now = NOW;
  const loader = createSnapshotLoader({ fetchImpl: mlb.fetchImpl, now: () => now });
  const answered = await loader.loadSnapshot(2026);

  mlb.down.add("standings");
  now += 24 * HOUR_MS;
  const failed = await loader.loadSnapshot(2026);
  now += 60 * 1000;
  const waiting = await loader.loadSnapshot(2026);

  assert.equal(mlb.countCalls("standings"), 2);
  assert.deepEqual([failed.failures, waiting.failures], [STANDINGS_FAILURE, STANDINGS_FAILURE]);
  assert.deepEqual(failed.missing, answered.missing);
});

test("a kept slow feed's answer MLB's check turns away is read again at once", async () => {
  const mlb = createFakeMlb();
  const values = new Map();
  const storage = {
    get: async (/** @type {string} */ key) => values.get(key),
    put: async (/** @type {string} */ key, /** @type {any} */ value) => {
      values.set(key, value);
    },
    delete: async (/** @type {string} */ key) => values.delete(key),
  };
  let now = NOW;
  const createLoaderOnStorage = () =>
    createSnapshotLoader({ fetchImpl: mlb.fetchImpl, now: () => now, storage });
  await createLoaderOnStorage().loadSnapshot(2026);
  const kept = [...values.values()].find(
    (record) => record.answer && "records" in record.answer.data,
  );
  kept.answer.data.records[0].teamRecords[0].wins = "many";

  now += 30 * 1000;
  const snapshot = await createLoaderOnStorage().loadSnapshot(2026);

  assert.deepEqual(snapshot.failures, {});
  assert.equal(mlb.countCalls("standings"), 2);
});

test("a verifying read between updates still names each feed that's failing", async () => {
  const mlb = createFlakyMlb();
  mlb.down.add("standings");
  let now = NOW;
  const loader = createSnapshotLoader({ fetchImpl: mlb.fetchImpl, now: () => now });
  await loader.loadSnapshot(2026);

  now += 60 * 1000;
  const verified = await loader.loadSnapshot(2026, { verify: true });

  assert.deepEqual(verified.failures, STANDINGS_FAILURE);
});

test("reads moments apart share one trip to MLB", async () => {
  const { mlb, loadSnapshot, advanceClock } = createTestLoader();
  await Promise.all([1, 2, 3].map(() => loadSnapshot()));
  const firstTrip = 5 + LIVE_GAME_IDS.length;
  assert.equal(mlb.calls.length, firstTrip);
  advanceClock(11000);
  await loadSnapshot();
  assert.equal(mlb.calls.length, firstTrip + 1 + LIVE_GAME_IDS.length);
});

const SLOW_REQUESTS = ["season", "standings", "postseason", "seasonGames"];

test("only the schedule is read every time, the postseason hourly, and the rest daily", async () => {
  const { mlb, loadSnapshot, advanceClock } = createTestLoader();
  await loadSnapshot();

  advanceClock(HOUR_MS);
  await loadSnapshot();
  assert.deepEqual(["schedule", ...SLOW_REQUESTS].map(mlb.countCalls), [2, 1, 1, 2, 1]);

  advanceClock(23 * HOUR_MS);
  await loadSnapshot();
  assert.deepEqual(["schedule", ...SLOW_REQUESTS].map(mlb.countCalls), [3, 2, 2, 3, 2]);
});

/** @param {any} schedule */
function finishLiveGame(schedule) {
  const finished = structuredClone(schedule);
  const live = finished.dates
    .flatMap((day) => day.games)
    .find((game) => game.status.abstractGameState === "Live");
  Object.assign(live.status, { abstractGameState: "Final", codedGameState: "F" });
  return finished;
}

test("a game that ends has the slow requests read again at once, and once more ten minutes on", async () => {
  const answers = {};
  const { mlb, loadSnapshot, advanceClock } = createTestLoader({ answers });
  await loadSnapshot();

  answers.schedule = finishLiveGame(EVENING.responses.schedule);
  advanceClock(30 * 1000);
  await loadSnapshot();
  await loadSnapshot();
  advanceClock(30 * 1000);
  await loadSnapshot();
  assert.deepEqual(SLOW_REQUESTS.map(mlb.countCalls), [1, 2, 2, 1]);

  advanceClock(10 * 60 * 1000);
  await loadSnapshot();
  assert.deepEqual(SLOW_REQUESTS.map(mlb.countCalls), [1, 3, 3, 1]);
});

test("a past season read whole is kept", async () => {
  const { mlb, loader, advanceClock } = createTestLoader();
  await loader.loadSnapshot(2025);
  const reads = mlb.calls.length;

  advanceClock(24 * HOUR_MS);
  await loader.loadSnapshot(2025);
  assert.equal(mlb.calls.length, reads);
});

test("a past season read while a request failed is read again, and kept once it's whole", async () => {
  const answers = { standings: { records: "not standings" } };
  const { mlb, loader, advanceClock } = createTestLoader({ answers });
  const partial = await loader.loadSnapshot(2025);
  assert.ok(partial.missing.length > 0);

  delete answers.standings;
  advanceClock(25 * HOUR_MS);
  const whole = await loader.loadSnapshot(2025);
  assert.deepEqual(whole.missing, []);
  const reads = mlb.calls.length;

  advanceClock(24 * HOUR_MS);
  await loader.loadSnapshot(2025);
  assert.equal(mlb.calls.length, reads);
});

test("MLB failing is reported", async () => {
  const { loadSnapshot } = createTestLoader({ status: 503 });
  await assert.rejects(loadSnapshot(), /MLB Stats API answered 503/);
});

const RELEASE = {
  version: "2.13.0",
  commit: "abc1234",
  builtAt: "2026-09-28T00:10:41.000Z",
  label: null,
};

// A build bundles the whole Worker and its page, so the tests of the bundle share one.
/** @type {Promise<any> | undefined} */
let bundle;
const loadBundle = () =>
  (bundle ??= import("../../../worker/build.mjs")
    .then(({ buildWorker }) => buildWorker("mlb", { release: RELEASE }))
    .then((script) => import(`data:text/javascript,${encodeURIComponent(script)}`)));

test("the deployable bundle builds and exports the Worker and its store", async () => {
  const { default: worker, SeasonStore } = await loadBundle();
  assert.equal(typeof worker.fetch, "function");
  assert.equal(typeof SeasonStore, "function");
});

test("the bundle serves the release it was built from", async () => {
  const { default: worker } = await loadBundle();
  const response = await worker.fetch(new Request("https://mlb-app.example/k3y/version.json"), {
    APP_KEY: "k3y",
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "application/json");
  assert.deepEqual(await response.json(), RELEASE);
});

test("a bundle built without a release has no version file", async () => {
  const { listBundledFiles } = await import("../../../worker/build.mjs");
  assert.equal(listBundledFiles("mlb", null)["version.json"], undefined);
});

test("the release names the version, the commit, and when it was built", async () => {
  const { readRelease } = await import("../../../worker/build.mjs");
  const git = (args) => (args[0] === "log" && args[1] === "-1" ? "b102733\n" : "");
  assert.deepEqual(readRelease("mlb", git, new Date("2026-09-28T00:10:41Z")), {
    version: "2.32.2",
    commit: "b102733",
    builtAt: "2026-09-28T00:10:41.000Z",
    label: null,
  });
});

test("without git, the build has no release", async () => {
  const { readRelease } = await import("../../../worker/build.mjs");
  const release = readRelease("mlb", () => {
    throw new Error("not a git repository");
  });
  assert.equal(release, null);
});

test("a loader that starts over on the same storage keeps what the last one read", async () => {
  const mlb = createFakeMlb();
  const storage = createMemoryStorage();
  let now = NOW;
  const createLoaderOnStorage = () =>
    createSnapshotLoader({ fetchImpl: mlb.fetchImpl, now: () => now, storage });
  await createLoaderOnStorage().loadSnapshot(2026);

  now += 30 * 1000;
  await createLoaderOnStorage().loadSnapshot(2026);
  assert.deepEqual(["schedule", ...SLOW_REQUESTS].map(mlb.countCalls), [2, 1, 1, 1, 1]);
});

/** @param {string} time */
async function countSecondReadCalls(time) {
  const mlb = createFakeMlb();
  let now = Date.parse(time);
  const loader = createSnapshotLoader({ fetchImpl: mlb.fetchImpl, now: () => now });
  const first = await loader.loadSnapshot(2026);
  assert.deepEqual(first.missing, []);
  const before = mlb.calls.length;
  now += 2 * 24 * HOUR_MS;
  await loader.loadSnapshot(2026);
  return mlb.calls.length - before;
}

test("once the calendar's year is past it, a season read whole is kept and never read again", async () => {
  assert.equal(await countSecondReadCalls("2027-01-15T17:00:00Z"), 0);
});

test("in the calendar's own year, a season is read again once its feeds are old, even once next year's is current", async () => {
  assert.ok((await countSecondReadCalls("2026-11-10T17:00:00Z")) > 0);
});

test("reminder verification refreshes game facts without rereading every league feed", async () => {
  const mlb = createFakeMlb();
  const loader = createSnapshotLoader({ fetchImpl: mlb.fetchImpl, now: () => NOW });
  await loader.loadSnapshot(2026);
  await loader.loadSnapshot(2026, { verify: true });
  assert.equal(mlb.countCalls("schedule"), 2);
  assert.equal(mlb.countCalls("postseason"), 2);
  assert.equal(mlb.countCalls("standings"), 1);
  assert.equal(mlb.countCalls("seasonGames"), 1);
});

test("a reminder verification takes the postseason's kept answer when it fails, since the days around today hold each game", async () => {
  let isPostseasonDown = false;
  const fetchImpl = async (/** @type {string} */ url) => {
    const kind = nameRequest(url);
    const answer = PLAYOFFS.responses[kind];
    if (!answer || (isPostseasonDown && kind === "postseason"))
      return new Response("", { status: 503 });
    return new Response(JSON.stringify(answer));
  };
  const now = Date.parse(PLAYOFFS.now);
  const loader = createSnapshotLoader({ fetchImpl, now: () => now });
  const answered = await loader.loadSnapshot(2026, { verify: true });
  isPostseasonDown = true;
  const verified = await loader.loadSnapshot(2026, { verify: true });
  assert.match(verified.failures.postseason, /answered 503/);
  assert.ok(MLBSnapshot.listReminderGames(answered)?.length);
  assert.deepEqual(
    MLBSnapshot.listReminderGames(verified),
    MLBSnapshot.listReminderGames(answered),
  );
});
