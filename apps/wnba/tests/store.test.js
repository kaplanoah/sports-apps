import { readFileSync } from "node:fs";
import { buildSnapshot, ESPN_STANDINGS_REQUEST, REQUESTS } from "../worker/src/adapters/wnba.js";
import test from "node:test";
import assert from "node:assert/strict";
import { BACKGROUND_JOBS } from "../page/js/background-jobs.js";
import { describeEspnBoxScore } from "../worker/src/adapters/espn-box-score.js";
import { nameScoreboardRequest, nameSummaryRequest } from "../worker/src/adapters/lead.js";
import { createSnapshotLoader } from "../worker/src/snapshot.js";
import { SeasonStore } from "../worker/src/store.js";
import { createDeferred } from "../../../tests/deferred.js";
import { createDurableObjectContext } from "../../../tests/durable-object-context.js";
import { createMemoryStorage, FAILED_FEED_WAIT_MS } from "../../../shared/worker/feed-keeper.js";
import { readAfternoonEspn } from "./espn-fixtures.js";
import {
  ESPN_BOX_SCORES,
  readLiveSummary,
  readServedPlayerIds,
} from "./espn-box-score-fixtures.js";
import { createIdentityLookup, nameIdentityModeKey } from "../../../shared/worker/identity.js";
import { listSeasonGames } from "../../../shared/worker/basketball-season.js";
import { isMintedId, VENDOR_ID } from "../../../shared/page/store-path.js";

for (const withHistory of [false, true]) {
  test(`${withHistory ? "active" : "idle"} history reports only background work that ran to Diagnostics`, async () => {
    const { ctx, stored } = createDurableObjectContext();
    const now = Date.parse("2026-09-30T20:00:00Z");
    const store = new SeasonStore(
      ctx,
      {},
      {
        fetchImpl: async () => new Response("", { status: 503 }),
        createLoadSnapshot: () => async () => {
          throw new Error("The WNBA didn't answer");
        },
        now: () => now,
      },
    );

    await store.startDueJobs(now);
    await Promise.all(store.jobRuns.values());
    if (withHistory) {
      await store.docs.write("live/current", { season: 2026 });
      await store.docs.write("seasons/2025", { year: 2025, games: [], series: [], slate: null });
    }
    store.startHistory(0, store.alarmGeneration);
    await store.historyRun;

    const saved = [...stored.keys()].filter((key) => key.endsWith("/status"));
    assert.deepEqual(
      saved.sort(),
      BACKGROUND_JOBS.filter((name) => withHistory || !name.endsWith("-history"))
        .map((name) => `${name}/status`)
        .sort(),
    );
  });
}

test("the real league store saves confirmed playoff reminder facts from its snapshot", async () => {
  const fixture = JSON.parse(
    readFileSync(new URL("./fixtures/2026-09-30-afternoon.json", import.meta.url), "utf8"),
  );
  const now = Date.parse(fixture.now);
  const snapshot = buildSnapshot(fixture.responses, { season: fixture.season, now });
  const { ctx, stored } = createDurableObjectContext();
  const store = new SeasonStore(
    ctx,
    {},
    { now: () => now, createLoadSnapshot: () => async () => snapshot },
  );
  await store.updateSeason();
  const facts = stored.get("push:reminder-games");
  assert.ok(facts);
  assert.deepEqual(
    facts.games.find((game) => game.id === "1042600132"),
    {
      id: "1042600132",
      season: 2026,
      start: 1790809200000,
      away: "Dream",
      home: "Mystics",
      networks: [],
    },
  );
});

/**
 * The id of each game a stored document names: anything with an id and a start.
 * @param {unknown} value
 * @returns {string[]}
 */
const listNamedGameIds = (value) =>
  value && typeof value === "object"
    ? [
        ...("id" in value && "start" in value ? [String(value.id)] : []),
        ...Object.values(value).flatMap(listNamedGameIds),
      ]
    : [];

const isGameDocument = (key) => /^(seasons|schedules|meetings)\//.test(key);

/** @param {Map<string, unknown>} stored */
const listStoredGameIds = (stored) =>
  [...stored]
    .filter(([key]) => isGameDocument(key))
    .flatMap(([, value]) => listNamedGameIds(value))
    .sort();

for (const mode of ["vendor", "internal"]) {
  test(`a store on ${mode === "vendor" ? "the league's" : "minted"} IDs saves every game by the ledger's ID for it, in each document, from one update to the next`, async () => {
    const fixture = JSON.parse(
      readFileSync(new URL("./fixtures/2026-09-30-afternoon.json", import.meta.url), "utf8"),
    );
    const { preview } = JSON.parse(
      readFileSync(new URL("./fixtures/2026-10-01-games.json", import.meta.url), "utf8"),
    );
    const now = Date.parse(fixture.now);
    const responses = { ...fixture.responses, schedule: preview.schedule };
    const feeds = {
      [REQUESTS.scoreboard]: responses.scoreboard,
      [REQUESTS.schedule]: responses.schedule,
      [REQUESTS.bracket(fixture.season)]: responses.bracket,
      [REQUESTS.standings(fixture.season)]: responses.standings,
    };
    const fetchImpl = async (url) =>
      url in feeds ? Response.json(feeds[url]) : new Response("", { status: 404 });
    const { ctx, stored } = createDurableObjectContext();
    stored.set(nameIdentityModeKey("wnba"), mode);
    await new SeasonStore(ctx, {}, { now: () => now, fetchImpl }).updateSeason();
    const lookup = createIdentityLookup(ctx.storage, "wnba");
    const league = buildSnapshot(responses, { season: fixture.season, now });
    const leagueIds = new Set(listSeasonGames(league).map((game) => game.id));
    const ids = await Promise.all([...leagueIds].map((id) => lookup.read("game", "wnba", id)));
    const saved = listStoredGameIds(stored);
    assert.ok([...stored.keys()].some((key) => key.startsWith("meetings/")));
    assert.deepEqual([...new Set(saved)].sort(), ids.sort());
    assert.ok(ids.every((id) => (mode === "vendor" ? VENDOR_ID.test(id) : isMintedId("game", id))));
    await new SeasonStore(ctx, {}, { now: () => now + 60_000, fetchImpl }).updateSeason();
    assert.deepEqual(listStoredGameIds(stored), saved);
  });
}

test("the real league store keeps what its last update saved when a reminder verification can't read the schedule", async () => {
  const fixture = JSON.parse(
    readFileSync(new URL("./fixtures/2026-09-30-afternoon.json", import.meta.url), "utf8"),
  );
  const now = Date.parse(fixture.now);
  const snapshot = buildSnapshot(fixture.responses, { season: fixture.season, now });
  const unverified = buildSnapshot(
    { ...fixture.responses, schedule: null },
    { season: fixture.season, now },
  );
  const { ctx, stored } = createDurableObjectContext();
  const store = new SeasonStore(
    ctx,
    {},
    {
      now: () => now,
      createLoadSnapshot: () => async (season, settings) =>
        settings?.verify ? unverified : snapshot,
    },
  );
  await store.updateSeason();
  const saved = structuredClone([...stored].filter(([key]) => key !== "push:reminder-games"));
  await store.verifyReminderGames();
  assert.deepEqual(
    [...stored].filter(([key]) => key !== "push:reminder-games"),
    saved,
  );
  assert.equal(stored.get("push:reminder-games").verifiedAt, null);
});

/**
 * A league store over the afternoon fixture's feeds, read through the real snapshot loader, with
 * each feed named in `downFeeds` answering a page instead, and ESPN answering `espn` by URL.
 * @param {{ espn?: Record<string, unknown>, loadDetails?: (...args: any[]) => Promise<any> }} [options]
 *   `loadDetails` stands in for the watched game loader
 */
function createLeagueStore({ espn = {}, loadDetails = undefined } = {}) {
  const fixture = JSON.parse(
    readFileSync(new URL("./fixtures/2026-09-30-afternoon.json", import.meta.url), "utf8"),
  );
  const now = Date.parse(fixture.now);
  const feeds = {
    [REQUESTS.scoreboard]: "scoreboard",
    [REQUESTS.schedule]: "schedule",
    [REQUESTS.bracket(fixture.season)]: "bracket",
    [REQUESTS.standings(fixture.season)]: "standings",
  };
  /** @type {Set<string>} */
  const downFeeds = new Set();
  /** @param {string} url */
  const fetchImpl = async (url) => {
    if (url in espn) return new Response(JSON.stringify(espn[url]));
    const feed = feeds[url];
    if (!feed) return new Response("", { status: 404 });
    if (downFeeds.has(feed)) return new Response("<!DOCTYPE html><html></html>");
    return new Response(JSON.stringify(fixture.responses[feed]));
  };
  const { ctx, stored } = createDurableObjectContext();
  const { loadSnapshot } = createSnapshotLoader({ fetchImpl, now: () => now });
  const store = new SeasonStore(
    ctx,
    {},
    { now: () => now, createLoadSnapshot: () => loadSnapshot, loadDetails },
  );
  return { store, stored, downFeeds, now };
}

test("the real league store verifies reminders from the kept schedule when the schedule fails and the scoreboard lists today's games", async () => {
  const { store, stored, downFeeds, now } = createLeagueStore();
  await store.updateSeason();
  downFeeds.add("schedule");
  await store.verifyReminderGames();
  const facts = stored.get("push:reminder-games");
  assert.equal(facts.verifiedAt, now);
  assert.ok(facts.games.some((game) => game.id === "1042600132"));
});

test("the real league store verifies reminders from the kept schedule when the scoreboard and schedule fail and ESPN answers for today's games", async () => {
  const { store, stored, downFeeds, now } = createLeagueStore({ espn: readAfternoonEspn() });
  await store.updateSeason();
  downFeeds.add("scoreboard").add("schedule");
  await store.verifyReminderGames();
  const facts = stored.get("push:reminder-games");
  assert.equal(facts.verifiedAt, now);
  assert.ok(facts.games.some((game) => game.id === "1042600132"));
});

function createOffseasonStore(time = "2026-10-30T12:00:00Z") {
  const fixture = JSON.parse(
    readFileSync(new URL("./fixtures/2026-09-30-afternoon.json", import.meta.url), "utf8"),
  );
  fixture.responses.scoreboard.scoreboard.games = [];
  for (const day of fixture.responses.schedule.leagueSchedule.gameDates)
    for (const game of day.games) {
      game.gameStatus = 3;
      game.gameStatusText = "Final";
    }
  const clock = { now: Date.parse(time) };
  const feeds = new Map(
    Object.entries(REQUESTS).map(([name, request]) => [
      typeof request === "function" ? request(fixture.season) : request,
      name,
    ]),
  );
  const { standings: espnStandings } = JSON.parse(
    readFileSync(new URL("./fixtures/2026-12-16-espn-season.json", import.meta.url), "utf8"),
  );
  const espnAnswers = new Map([
    [ESPN_STANDINGS_REQUEST(fixture.season, { isLeagueWide: true }), espnStandings.league],
    [ESPN_STANDINGS_REQUEST(fixture.season), espnStandings.conferences],
  ]);
  for (const url of espnAnswers.keys()) feeds.set(url, "espnStandings");
  const reads = new Map();
  const downFeeds = new Set();
  const fetchImpl = async (url) => {
    const request = new URL(url);
    const name =
      feeds.get(url) ??
      (new URL(url).searchParams.get("dates")?.length === 8 ? "backup" : "networks");
    reads.set(name, (reads.get(name) ?? 0) + 1);
    const isUpcoming =
      request.searchParams.get("Season") === "2027" ||
      request.searchParams.get("SeasonYear") === "2027";
    if (downFeeds.has(name) || (isUpcoming && downFeeds.has("upcoming"))) {
      if (name === "standings") throw new Error("No answer in 8000 ms");
      return new Response("<title>WNBA.com - Official Site of the WNBA</title>");
    }
    return Response.json(espnAnswers.get(url) ?? fixture.responses[name] ?? { events: [] });
  };
  const { ctx, stored } = createDurableObjectContext();
  const storage = createMemoryStorage();
  const restartStore = () =>
    new SeasonStore(
      ctx,
      {},
      {
        now: () => clock.now,
        createLoadSnapshot: () =>
          createSnapshotLoader({
            fetchImpl,
            storage,
            now: () => clock.now,
            readDoc: (key) => ctx.storage.get(key),
          }).loadSnapshot,
      },
    );
  return { clock, reads, downFeeds, stored, restartStore };
}

test("offseason slow-feed failures retry on the store's schedule and recover across loader restarts", async (t) => {
  for (const failedFeeds of [["schedule"], ["standings"], ["bracket"], ["schedule", "standings"]]) {
    await t.test(failedFeeds.join(" and "), async () => {
      const { clock, reads, downFeeds, stored, restartStore } = createOffseasonStore();
      let store = restartStore();
      const dayMs = 24 * 60 * 60 * 1000;
      const hourMs = 60 * 60 * 1000;
      assert.equal(await store.updateSeasonWhenDue(clock.now), clock.now + hourMs);
      const saved = structuredClone(stored.get("seasons/2026"));
      clock.now += dayMs;
      failedFeeds.forEach((name) => downFeeds.add(name));
      const failedAt = clock.now;
      assert.equal(await store.updateSeasonWhenDue(clock.now), failedAt + FAILED_FEED_WAIT_MS);
      assert.deepEqual(Object.keys(stored.get("live/feeds").failing).sort(), failedFeeds.sort());
      assert.deepEqual(stored.get("seasons/2026").standings, saved.standings);
      assert.deepEqual(stored.get("seasons/2026").games, saved.games);
      const failedReads = new Map(reads);
      store = restartStore();
      clock.now += FAILED_FEED_WAIT_MS - 1;
      await store.updateSeasonWhenDue(clock.now);
      assert.deepEqual(reads, failedReads);
      clock.now += 1;
      assert.equal(await store.updateSeasonWhenDue(clock.now), clock.now + FAILED_FEED_WAIT_MS);
      for (const name of failedFeeds) {
        assert.equal(reads.get(name), failedReads.get(name) + 1);
        assert.equal(
          stored.get("live/feeds").failing[name].since,
          new Date(failedAt).toISOString(),
        );
      }
      downFeeds.clear();
      store = restartStore();
      clock.now += FAILED_FEED_WAIT_MS;
      assert.equal(await store.updateSeasonWhenDue(clock.now), failedAt + hourMs);
      assert.deepEqual(stored.get("live/feeds").failing, {});
      for (const name of failedFeeds) assert.equal(reads.get(name), failedReads.get(name) + 2);
      for (const name of ["schedule", "standings", "bracket"].filter(
        (name) => !failedFeeds.includes(name),
      ))
        assert.equal(reads.get(name), failedReads.get(name));
    });
  }
});

test("offseason backup probes wake the store hourly and retry failures across restarts", async () => {
  const { clock, reads, downFeeds, stored, restartStore } = createOffseasonStore();
  const hourMs = 60 * 60 * 1000;
  let store = restartStore();
  const firstProbeAt = await store.updateSeasonWhenDue(clock.now);
  assert.equal(firstProbeAt, clock.now + hourMs);
  assert.equal(reads.has("backup"), false);
  const networkReads = reads.get("networks");
  assert.equal(reads.get("scoreboard"), 1);
  store = restartStore();
  clock.now = firstProbeAt - 1;
  await store.updateSeasonWhenDue(clock.now);
  assert.equal(reads.has("backup"), false);
  clock.now = firstProbeAt;
  assert.equal(await store.updateSeasonWhenDue(clock.now), clock.now + hourMs);
  assert.equal(reads.get("backup"), 2);
  assert.equal(reads.get("networks"), networkReads);
  assert.equal(reads.get("scoreboard"), 2);
  assert.deepEqual(stored.get("live/feeds")?.failing ?? {}, {});
  clock.now += hourMs;
  downFeeds.add("backup");
  const failedAt = clock.now;
  assert.equal(await store.updateSeasonWhenDue(clock.now), clock.now + FAILED_FEED_WAIT_MS);
  assert.equal(reads.get("backup"), 4);
  assert.deepEqual(Object.keys(stored.get("live/feeds").failing), ["backup"]);
  store = restartStore();
  clock.now += FAILED_FEED_WAIT_MS - 1;
  await store.updateSeasonWhenDue(clock.now);
  assert.equal(reads.get("backup"), 4);
  clock.now += 1;
  assert.equal(await store.updateSeasonWhenDue(clock.now), clock.now + FAILED_FEED_WAIT_MS);
  assert.equal(reads.get("backup"), 6);
  assert.equal(stored.get("live/feeds").failing.backup.since, new Date(failedAt).toISOString());
  downFeeds.clear();
  store = restartStore();
  clock.now += FAILED_FEED_WAIT_MS;
  assert.equal(await store.updateSeasonWhenDue(clock.now), clock.now + hourMs);
  assert.equal(reads.get("backup"), 8);
  assert.deepEqual(stored.get("live/feeds").failing, {});
  for (const name of ["schedule", "standings", "bracket"]) assert.equal(reads.get(name), 1);
  assert.equal(reads.get("networks"), networkReads);
  assert.equal(reads.get("scoreboard"), 5);
});

test("a future WNBA season's failed feeds do not make January retry all season reads", async () => {
  const { clock, reads, downFeeds, stored, restartStore } =
    createOffseasonStore("2027-01-10T12:00:00Z");
  downFeeds.add("upcoming");
  const hourMs = 60 * 60_000;
  const firstAt = clock.now;
  assert.equal(await restartStore().updateSeasonWhenDue(clock.now), firstAt + hourMs);
  assert.equal(stored.get("live/current").season, 2026);
  assert.deepEqual(stored.get("live/feeds")?.failing ?? {}, {});
  const firstReads = new Map(reads);
  for (let minute = 5; minute < 60; minute += 5) {
    clock.now = firstAt + minute * 60_000;
    assert.equal(await restartStore().updateSeasonWhenDue(clock.now), firstAt + hourMs);
    assert.deepEqual(reads, firstReads);
  }
  clock.now = firstAt + hourMs;
  assert.equal(await restartStore().updateSeasonWhenDue(clock.now), clock.now + hourMs);
  assert.equal(reads.get("scoreboard"), 4);
  assert.equal(reads.get("backup"), 2);
  for (const name of ["schedule", "standings", "bracket"])
    assert.equal(reads.get(name), firstReads.get(name));
});

test("feed deadlines preserve faster live polling and do not turn unrelated failures into retries", async () => {
  const fixture = JSON.parse(
    readFileSync(new URL("./fixtures/2026-09-30-afternoon.json", import.meta.url), "utf8"),
  );
  const now = Date.parse(fixture.now);
  const snapshot = buildSnapshot(fixture.responses, { season: fixture.season, now });
  for (const { games, failures, nextReadAt, delay } of [
    { games: [], failures: {}, delay: 24 * 60 * 60 * 1000 },
    {
      games: [],
      failures: { scoreboard: "idle", networks: "down" },
      delay: 24 * 60 * 60 * 1000,
    },
    {
      games: [],
      failures: { backup: "down" },
      nextReadAt: now + FAILED_FEED_WAIT_MS,
      delay: FAILED_FEED_WAIT_MS,
    },
    {
      games: [{ ...snapshot.games[0], state: "live", period: 3, clock: "6:00" }],
      failures: { standings: "down" },
      nextReadAt: now + FAILED_FEED_WAIT_MS,
      delay: 15 * 1000,
    },
    {
      games: [{ ...snapshot.games[0], state: "live", period: 4, clock: "4:00" }],
      failures: { schedule: "down" },
      nextReadAt: now + FAILED_FEED_WAIT_MS,
      delay: 5 * 1000,
    },
  ]) {
    const { ctx } = createDurableObjectContext();
    const store = new SeasonStore(
      ctx,
      {},
      {
        now: () => now,
        createLoadSnapshot: () => async () => ({
          ...snapshot,
          games,
          nearestGames: [],
          failures,
          nextReadAt,
        }),
      },
    );
    assert.equal(await store.updateSeason(), delay);
  }
});

/**
 * The real league store with a page watching a live game, whose feeds answer through the store's
 * injected fetch while the global fetch fails the test that uses it.
 * @param {import("node:test").TestContext} context
 * @param {(url: string) => Response} answer
 */
function createWatchingStore(context, answer) {
  const gameId = "1042600112";
  const { game } = ESPN_BOX_SCORES.games[gameId];
  const snapshot = /** @type {any} */ ({
    games: [
      {
        id: gameId,
        season: 2026,
        isCupFinal: false,
        state: "live",
        away: { team: game.away },
        home: { team: game.home },
        start: game.start,
      },
    ],
    nearestGames: [],
  });
  const globalFetch = context.mock.method(globalThis, "fetch", async () => {
    throw new Error("the global fetch was used");
  });
  /** @type {string[]} */
  const requests = [];
  const { ctx } = createDurableObjectContext();
  const store = new SeasonStore(
    ctx,
    {},
    {
      fetchImpl: async (url) => {
        requests.push(url);
        return answer(url);
      },
    },
  );
  ctx.acceptWebSocket({ deserializeAttachment: () => ({ watching: [`games/${gameId}`] }) });
  return { store, snapshot, requests, globalFetch, gameId };
}

test("the real league store reads a watched game's details through the fetch it was given", async (context) => {
  const liveSummary = readLiveSummary("1042600112");
  const { game, eventId, scoreboard } = ESPN_BOX_SCORES.games["1042600112"];
  /** @type {Record<string, any>} */
  const answers = {
    [nameScoreboardRequest(game.start)]: scoreboard,
    [nameSummaryRequest(eventId)]: liveSummary,
  };
  const { store, snapshot, requests, globalFetch, gameId } = createWatchingStore(context, (url) =>
    url in answers ? Response.json(answers[url]) : new Response("", { status: 503 }),
  );
  await store.refreshWatchedDetails(snapshot);
  assert.ok(requests.includes(nameSummaryRequest(eventId)));
  assert.equal(globalFetch.mock.callCount(), 0);
  const { boxScore } = await store.docs.read(`games/${gameId}`);
  assert.deepEqual(
    boxScore,
    describeEspnBoxScore(
      liveSummary,
      { id: gameId, season: 2026, isCupFinal: false },
      readServedPlayerIds(liveSummary, boxScore),
    ),
  );
});

test("the real league store keeps a watched game's saved details when the fetch it was given fails", async (context) => {
  const { store, snapshot, requests, globalFetch, gameId } = createWatchingStore(
    context,
    () => new Response("", { status: 503 }),
  );
  const saved = { boxScore: { state: "live" }, lead: { periods: 1 } };
  await store.updateDoc(`games/${gameId}`, () => saved);
  await store.refreshWatchedDetails(snapshot);
  assert.ok(requests.length > 0);
  assert.ok(requests.every((url) => new URL(url).hostname === "site.api.espn.com"));
  assert.equal(globalFetch.mock.callCount(), 0);
  const { boxScore, lead } = await store.docs.read(`games/${gameId}`);
  assert.deepEqual({ boxScore, lead }, saved);
});

test("a watched game's slow read keeps the box score it read and a lead saved while it ran", async () => {
  const { promise: started, resolve: announceRead } = createDeferred();
  const { promise: held, resolve: releaseRead } = createDeferred();
  const { store, stored } = createLeagueStore({
    loadDetails: async (id, snapshot, kept) => {
      announceRead();
      await held;
      return { ...kept, boxScore: { state: "live 2" } };
    },
  });
  const key = "games/1042600132";
  await store.updateDoc(key, () => ({ boxScore: { state: "live" }, lead: { periods: 1 } }));

  const refreshing = store.refreshDetails("1042600132", null);
  await started;
  await store.updateDoc(key, (latest) => ({ ...latest, lead: { periods: 2 } }));
  releaseRead();
  await refreshing;

  assert.deepEqual(stored.get(key).boxScore, { state: "live 2" });
  assert.deepEqual(stored.get(key).lead, { periods: 2 });
});
