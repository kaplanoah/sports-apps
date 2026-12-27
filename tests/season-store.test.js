import { createDeferred } from "./deferred.js";
import test, { mock } from "node:test";
import assert from "node:assert/strict";
import {
  LEAGUE_READS_COUNT,
  createSeasonStore,
  readStoreHealth,
  readStoreDoc,
} from "../shared/worker/season-store.js";
import { nameCountKey } from "../shared/worker/background-job.js";
import { createDurableObjectContext, fireNextAlarm } from "./durable-object-context.js";
import { createClaudeService } from "../services/claude/worker/src/service.js";
import { identityPolicy as wnbaIdentityPolicy } from "../apps/wnba/worker/src/identity-policy.js";
import { IDENTITY_MIGRATION_KEY, nameIdentityModeKey } from "../shared/worker/identity.js";
import { keep } from "../shared/worker/identity-migration.js";
import { PUSH_PRIVATE_PREFIXES } from "../shared/worker/push.js";
import { createPrivateStorage } from "../shared/worker/private-storage.js";
import { LEAGUE } from "./league-store.js";
import { STORE_ENV, encryptRecord } from "./store-key.js";

const ORIGIN = "https://app.example";

// A league with nothing to update.
const QUIET_LEAGUE = { ...LEAGUE, describeSnapshotStatus: () => ({ error: "" }) };

const NOW = Date.parse("2026-09-30T20:00:00Z");

test("history waits for live jobs and reminders and spends only the alarm's remaining requests", async () => {
  const events = [];
  let finishLive;
  const pendingLive = new Promise((resolve) => {
    finishLive = resolve;
  });
  let requests = 0;
  const Store = createSeasonStore({
    ...QUIET_LEAGUE,
    backgroundJobs: {
      details: {
        chooseDelay: () => 60000,
        async updateStore(context) {
          events.push("live");
          await pendingLive;
          for (let index = 0; index < 38; index += 1)
            await context.fetchImpl("https://feed.example/live");
          events.push("live finished");
        },
        async updateHistory(context) {
          events.push("history");
          for (let index = 0; index < 4; index += 1)
            await context.fetchImpl("https://feed.example/history");
        },
      },
    },
  });
  const { ctx } = createDurableObjectContext();
  const store = new Store(
    ctx,
    {},
    {
      now: () => NOW,
      fetchImpl: async () => {
        requests += 1;
        return new Response();
      },
    },
  );
  store.reminders.checkDue = async () => {
    events.push("reminders");
  };
  await store.alarm();
  assert.deepEqual(events, ["reminders", "live"]);
  const history = store.historyRun;
  finishLive();
  await history;
  assert.deepEqual(events, ["reminders", "live", "live finished", "history"]);
  assert.equal(requests, 40);
});

test("every reader a store with a ledger builds names a record by its minted ID and asks the league by the league's", async () => {
  /** @type {Map<string, import("../shared/worker/identity.js").RecordIds>} */
  const readers = new Map();
  const Store = createSeasonStore({
    ...QUIET_LEAGUE,
    identity: wnbaIdentityPolicy,
    createLoadDetails: ({ recordIds }) => {
      readers.set("details", recordIds);
      return async () => null;
    },
    createReadDetail: ({ recordIds }) => {
      readers.set("detail read", recordIds);
      return async () => null;
    },
    backgroundJobs: {
      details: {
        chooseDelay: () => 60000,
        async updateStore({ recordIds }) {
          readers.set("live job", recordIds);
        },
        async updateHistory({ recordIds }) {
          readers.set("history job", recordIds);
        },
      },
    },
  });
  const { ctx } = createDurableObjectContext();
  const store = new Store(ctx, {}, { now: () => NOW, fetchImpl: async () => new Response() });
  store.reminders.checkDue = async () => {};
  const leagueId = "1022600001";
  const mintedId = "g_5f2a9c41d07e";
  await store.identities.lookup.save([
    {
      type: "game",
      vendor: wnbaIdentityPolicy.vendor,
      vendorId: leagueId,
      internalId: mintedId,
      facts: {
        id: mintedId,
        away: "LVA",
        home: "IND",
        start: "2026-09-29T22:30:00Z",
        season: 2026,
        isCupFinal: false,
      },
      evidence: { method: "existing-id" },
    },
  ]);
  await store.alarm();
  await store.historyRun;
  assert.deepEqual([...readers.keys()].sort(), [
    "detail read",
    "details",
    "history job",
    "live job",
  ]);
  for (const [reader, recordIds] of readers) {
    assert.equal(await recordIds.resolve("game", leagueId), mintedId, reader);
  }
});

/**
 * A store that keeps its WNBA records under minted IDs and one record only its league knows.
 * @param {"vendor" | "internal" | undefined} storeIdMode
 * @param {{ release?: string, stored?: Record<string, unknown>, env?: object }} [options]
 */
async function createMovingStore(storeIdMode, { release, stored = {}, env = {} } = {}) {
  const context = createDurableObjectContext();
  await context.ctx.storage.put({
    [nameIdentityModeKey("wnba")]: "internal",
    "lineups/2026": { starters: [] },
    ...stored,
  });
  const Store = createSeasonStore({
    ...QUIET_LEAGUE,
    release,
    identity: { ...wnbaIdentityPolicy, storeIdMode },
    recordRenames: [{ matches: (key) => key.startsWith("lineups/"), rename: keep }],
  });
  const store = new Store(context.ctx, env, { now: () => NOW });
  await Promise.all(context.blocked);
  return { context, store };
}

test("a store moves its records to its league's ID mode, by its league's renames, before any event reaches it", async () => {
  const { context, store } = await createMovingStore("vendor");
  assert.equal(context.blocked.length, 1);
  assert.equal(context.stored.get(nameIdentityModeKey("wnba")), "vendor");
  assert.deepEqual(context.stored.get("lineups/2026"), { starters: [] });
  const { migration } = await store.identities.readStatus();
  assert.deepEqual(migration, {
    target: "vendor",
    release: null,
    startedAt: new Date(NOW).toISOString(),
    migratedAt: new Date(NOW).toISOString(),
    changed: 1,
  });
});

for (const isEncrypted of [false, true])
  test(`a store that moves its records moves what ${isEncrypted ? "an encrypted" : "a plain"} device names too`, async () => {
    const key = "push:subscription:device";
    const device = { endpoint: "https://push.example.com/device" };
    const record = { ...device, reminderReceipts: { g_5f2a9c41d07e: NOW } };
    const { context } = await createMovingStore("vendor", {
      stored: { [key]: isEncrypted ? encryptRecord(key, record) : record },
      env: STORE_ENV,
    });
    assert.equal(context.stored.get(nameIdentityModeKey("wnba")), "vendor");
    const storage = createPrivateStorage(
      context.ctx.storage,
      STORE_ENV.STORE_KEY,
      PUSH_PRIVATE_PREFIXES,
    );
    assert.ok(context.stored.get(key).encrypted);
    assert.deepEqual(await storage.get(key), { ...device, reminderReceipts: {} });
  });

test("a store encrypts the devices and signing key an earlier release stored, and leaves the rest", async () => {
  const records = {
    "push:subscription:device": { endpoint: "https://push.example.com/device" },
    "push:retired:old": { endpoint: "https://push.example.com/old" },
    "push:signing-key": { d: "private" },
  };
  const facts = { games: [], verifiedAt: null };
  const stored = { ...records, "push:reminder-games": facts };
  const { context } = await createMovingStore(undefined, { stored, env: STORE_ENV });
  const storage = createPrivateStorage(
    context.ctx.storage,
    STORE_ENV.STORE_KEY,
    PUSH_PRIVATE_PREFIXES,
  );
  for (const [key, record] of Object.entries(records)) {
    assert.deepEqual(Object.keys(context.stored.get(key)), ["encrypted"], key);
    assert.deepEqual(await storage.get(key), record);
  }
  assert.deepEqual(context.stored.get("push:reminder-games"), facts);
});

test("a store that can't open its devices still updates its season, status, and jobs on time", async (context) => {
  context.mock.method(console, "error", () => {});
  let runs = 0;
  const pollDelay = 3 * 60 * 60_000;
  const Store = createSeasonStore({
    ...QUIET_LEAGUE,
    loadCurrentSnapshot: async () => ({ season: 2026 }),
    listReminderGames: () => [],
    choosePollDelay: () => pollDelay,
    backgroundJobs: {
      details: {
        chooseDelay: () => 2 * pollDelay,
        async updateStore() {
          runs += 1;
        },
      },
    },
  });
  const { ctx, stored } = createDurableObjectContext();
  const otherKey = "push:subscription:other";
  stored.set("push:subscription:device", encryptRecord(otherKey, { endpoint: "" }));
  const store = new Store(ctx, STORE_ENV, { now: () => NOW });
  await store.alarm();
  await Promise.all(store.jobRuns.values());
  assert.equal(runs, 1);
  assert.equal((await store.docs.read("live/status")).error, "");
  assert.equal(await ctx.storage.getAlarm(), NOW + 10 * 60_000);
});

test("a store on a new release moves its records at once, past the refusal an earlier release saved", async () => {
  const refusal = {
    target: "vendor",
    release: "old-commit",
    refusal: "unknown-record",
    at: new Date(NOW - 60_000).toISOString(),
    retryAt: new Date(NOW + 60_000).toISOString(),
  };
  const { context, store } = await createMovingStore("vendor", {
    release: "new-commit",
    stored: { [IDENTITY_MIGRATION_KEY]: refusal },
  });

  assert.equal(context.stored.get(nameIdentityModeKey("wnba")), "vendor");
  const { migration } = await store.identities.readStatus();
  assert.equal(migration.release, "new-commit");
});

test("a store whose league names no ID mode to move to leaves its records as they are", async () => {
  const { context, store } = await createMovingStore(undefined);
  assert.equal(context.blocked.length, 1);
  assert.equal(context.stored.get(nameIdentityModeKey("wnba")), "internal");
  assert.equal((await store.identities.readStatus()).migration, null);
});

const patchSeason = (store, body) =>
  store.fetch(
    new Request(`${ORIGIN}/store/seasons/2026`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );

test("a store waits as long as its league says before the next update", async () => {
  const context = createDurableObjectContext();
  const SeasonStore = createSeasonStore(QUIET_LEAGUE);
  const store = new SeasonStore(context.ctx, {}, { now: () => NOW });

  await store.alarm();

  assert.equal(await context.ctx.storage.getAlarm(), NOW + 60_000);
});

test("feed deadlines arm the actual alarm before a quiet league's next poll", async () => {
  const context = createDurableObjectContext();
  const clock = { now: NOW };
  const feedAt = NOW + 5 * 60_000;
  let reads = 0;
  const SeasonStore = createSeasonStore({
    ...QUIET_LEAGUE,
    choosePollDelay: () => 24 * 60 * 60_000,
    loadCurrentSnapshot: async () => {
      reads += 1;
      return { season: 2026, ...(reads === 1 && { nextReadAt: feedAt }) };
    },
  });
  const store = new SeasonStore(context.ctx, {}, { now: () => clock.now });
  await store.alarm();
  assert.equal(await context.ctx.storage.getAlarm(), feedAt);
  clock.now = feedAt - 1;
  await store.alarm();
  assert.equal(reads, 1);
  await fireNextAlarm(store, context, clock);
  assert.equal(reads, 2);
  assert.equal(await context.ctx.storage.getAlarm(), clock.now + 24 * 60 * 60_000);
});

for (const verified of [true, false]) {
  test(`reminder verification preserves feed deadlines when games are ${verified ? "confirmed" : "unconfirmed"}`, async () => {
    const context = createDurableObjectContext();
    const clock = { now: NOW };
    const feedAt = NOW + 5 * 60_000;
    let reads = 0;
    const SeasonStore = createSeasonStore({
      ...QUIET_LEAGUE,
      choosePollDelay: () => 3 * 60 * 60_000,
      listReminderGames: (snapshot) => snapshot.games,
      loadCurrentSnapshot: async () => {
        reads += 1;
        return { season: 2026, games: verified ? [] : null, nextReadAt: feedAt };
      },
    });
    let store = new SeasonStore(context.ctx, {}, { now: () => clock.now });
    await context.ctx.storage.put("poll:schedule", { dueAt: NOW + 3 * 60 * 60_000 });
    await context.ctx.storage.setAlarm(NOW);
    store.reminders.checkDue = () => store.verifyReminderGames();
    await store.alarm();
    assert.equal(await context.ctx.storage.getAlarm(), feedAt);
    assert.equal((await context.ctx.storage.get("poll:schedule")).dueAt, feedAt);
    store = new SeasonStore(context.ctx, {}, { now: () => clock.now });
    clock.now = feedAt - 1;
    await store.alarm();
    assert.equal(reads, 1);
    await fireNextAlarm(store, context, clock);
    assert.equal(reads, 2);
  });
}

test("the Worker reads a document the store keeps, and null for one it doesn't", async () => {
  const context = createDurableObjectContext();
  const SeasonStore = createSeasonStore(QUIET_LEAGUE);
  const store = new SeasonStore(context.ctx, {}, { now: () => NOW });
  await store.docs.write("rosters/2026-NYL", { team: "NYL", players: [] });
  const env = {
    STORE: {
      idFromName: (/** @type {string} */ name) => name,
      get: () => ({ fetch: (/** @type {string} */ url) => store.fetch(new Request(url)) }),
    },
  };

  assert.deepEqual(await readStoreDoc(env, "rosters/2026-NYL"), { players: [], team: "NYL" });
  assert.equal(await readStoreDoc(env, "rosters/2026-ATL"), null);
  await assert.rejects(readStoreDoc(env, "rosters/2026/NYL"), /The store answered 404/);
});

test("the Worker reads which feeds are failing, as none before the store has saved anything, and throws when the store doesn't answer", async () => {
  const context = createDurableObjectContext();
  const SeasonStore = createSeasonStore(QUIET_LEAGUE);
  const store = new SeasonStore(context.ctx, {}, { now: () => NOW });
  const env = {
    STORE: {
      idFromName: (/** @type {string} */ name) => name,
      get: () => ({ fetch: (/** @type {string} */ url) => store.fetch(new Request(url)) }),
    },
  };
  const broken = {
    STORE: { idFromName: () => "store", get: () => ({ fetch: async () => Response.error() }) },
  };

  assert.deepEqual(await readStoreHealth(env), { feeds: {} });
  await assert.rejects(readStoreHealth(broken));
});

test("a store keeps each failing feed from its first failure in a row, and drops it once it answers", async () => {
  const context = createDurableObjectContext();
  let now = NOW;
  /** @type {Record<string, string>} */
  let failures = { scoreboard: "404 for /scoreboard" };
  const SeasonStore = createSeasonStore({
    ...QUIET_LEAGUE,
    loadCurrentSnapshot: async () => ({ season: 2026, failures }),
  });
  const store = new SeasonStore(context.ctx, {}, { now: () => now });

  await store.loadAndSaveSeason();
  now += 60_000;
  failures = { scoreboard: "timed out", backup: "500 for /backup" };
  await store.loadAndSaveSeason();

  assert.deepEqual(await context.ctx.storage.get("live/feeds"), {
    failing: {
      backup: { reason: "500 for /backup", since: new Date(now).toISOString() },
      scoreboard: { reason: "timed out", since: new Date(NOW).toISOString() },
    },
  });

  failures = { backup: "500 for /backup" };
  await store.loadAndSaveSeason();
  assert.deepEqual(Object.keys((await context.ctx.storage.get("live/feeds")).failing), ["backup"]);
});

test("a store notes a loaded snapshot's feed failures even when saving it fails", async () => {
  const context = createDurableObjectContext();
  let now = NOW;
  let isLoading = false;
  const SeasonStore = createSeasonStore({
    ...QUIET_LEAGUE,
    loadCurrentSnapshot: async () => {
      if (!isLoading) throw new Error("The league answered 503");
      return { season: 2026, failures: { standings: "502 for /standings" } };
    },
    saveSnapshot: async () => {
      throw new Error("The document is too big");
    },
  });
  const store = new SeasonStore(context.ctx, {}, { now: () => now });

  await store.loadAndSaveSeason();
  isLoading = true;
  now += 60_000;
  await store.loadAndSaveSeason();

  assert.deepEqual(await context.ctx.storage.get("live/feeds"), {
    failing: { standings: { reason: "502 for /standings", since: new Date(now).toISOString() } },
  });
});

test("a league that fails to load counts as a failing feed, keeping the feeds failing before", async () => {
  const context = createDurableObjectContext();
  let now = NOW;
  let isLoading = true;
  const SeasonStore = createSeasonStore({
    ...QUIET_LEAGUE,
    loadCurrentSnapshot: async () => {
      if (!isLoading) throw new Error("The league answered 503");
      return { season: 2026, failures: { scoreboard: "404 for /scoreboard" } };
    },
  });
  const store = new SeasonStore(context.ctx, {}, { now: () => now });

  await store.loadAndSaveSeason();
  isLoading = false;
  now += 60_000;
  await store.loadAndSaveSeason();

  assert.deepEqual(await context.ctx.storage.get("live/feeds"), {
    failing: {
      league: { reason: "The league answered 503", since: new Date(now).toISOString() },
      scoreboard: { reason: "404 for /scoreboard", since: new Date(NOW).toISOString() },
    },
  });
});

test("a background job's failing feeds count in the store's health under the job's name beside the update's, from their first failure in a row until a run reads them again", async () => {
  const context = createDurableObjectContext();
  let now = NOW;
  /** @type {Record<string, string>} */
  let jobFailures = { roster: "No answer in 8000 ms" };
  const SeasonStore = createSeasonStore({
    ...QUIET_LEAGUE,
    loadCurrentSnapshot: async () => ({
      season: 2026,
      failures: { standings: "No answer in 8000 ms" },
    }),
    backgroundJobs: {
      players: {
        chooseDelay: () => 60_000,
        updateStore: async (/** @type {any} */ { saveFeedFailures }) => {
          await saveFeedFailures(jobFailures);
        },
        updateHistory: async (/** @type {any} */ { saveFeedFailures }) => {
          await saveFeedFailures?.({ playerList: "No answer in 8000 ms" });
        },
      },
    },
  });
  const store = new SeasonStore(context.ctx, {}, { now: () => now });
  const env = {
    STORE: {
      idFromName: (/** @type {string} */ name) => name,
      get: () => ({ fetch: (/** @type {string} */ url) => store.fetch(new Request(url)) }),
    },
  };
  const runJobs = async () => {
    await store.alarm();
    await store.jobRuns.get("players");
    await store.historyRun;
  };
  const since = new Date(NOW).toISOString();

  await runJobs();
  now += 60_000;
  jobFailures = { roster: "404 for /roster", espnRoster: "No answer in 8000 ms" };
  await runJobs();
  await store.loadAndSaveSeason();

  assert.deepEqual((await readStoreHealth(env)).feeds, {
    "players.espnRoster": { reason: "No answer in 8000 ms", since: new Date(now).toISOString() },
    "players.roster": { reason: "404 for /roster", since },
    standings: { reason: "No answer in 8000 ms", since },
  });

  now += 60_000;
  jobFailures = { espnRoster: "No answer in 8000 ms" };
  await runJobs();
  assert.deepEqual(Object.keys((await readStoreHealth(env)).feeds), [
    "standings",
    "players.espnRoster",
  ]);
});

test("a store takes no changes from the page", async () => {
  const context = createDurableObjectContext();
  const SeasonStore = createSeasonStore(QUIET_LEAGUE);
  const store = new SeasonStore(context.ctx, {});

  const refused = await patchSeason(store, { seenAt: "2026-09-30T20:00:00Z" });

  assert.equal(refused.status, 405);
  assert.equal((await refused.json()).error.message, "GET only.");
  assert.equal(refused.headers.get("allow"), "GET");
  assert.equal(await context.ctx.storage.get("seasons/2026"), undefined);
});

test("a store saves the status of each update, with blanks for what it doesn't say", async () => {
  const context = createDurableObjectContext();
  const SeasonStore = createSeasonStore({
    ...QUIET_LEAGUE,
    describeSnapshotStatus: () => ({ error: "feeds_missing", detail: "standings" }),
    statusFields: { standIn: "" },
  });
  const store = new SeasonStore(context.ctx, {}, { now: () => NOW });

  await store.alarm();

  assert.deepEqual(await context.ctx.storage.get("live/status"), {
    at: "2026-09-30T20:00:00.000Z",
    detail: "standings",
    error: "feeds_missing",
    standIn: "",
    write: "",
  });
});

test("a store leaves the saved status alone while it says the same", async () => {
  const context = createDurableObjectContext();
  let now = NOW;
  const SeasonStore = createSeasonStore(QUIET_LEAGUE);
  const store = new SeasonStore(context.ctx, {}, { now: () => now });

  await store.alarm();
  now += 60_000;
  await store.alarm();

  assert.equal((await context.ctx.storage.get("live/status")).at, "2026-09-30T20:00:00.000Z");
});

test("a status saved before its league had a field reads that field as blank", async () => {
  const context = createDurableObjectContext();
  const saved = { at: "2026-09-30T19:00:00.000Z", detail: "", error: "", write: "" };
  await context.ctx.storage.put("live/status", saved);
  const SeasonStore = createSeasonStore({ ...QUIET_LEAGUE, statusFields: { standIn: "" } });
  const store = new SeasonStore(context.ctx, {}, { now: () => NOW });

  await store.alarm();

  assert.deepEqual(await context.ctx.storage.get("live/status"), saved);
});

test("a store that can't read its league says why and waits longer after each failure", async () => {
  const context = createDurableObjectContext();
  const SeasonStore = createSeasonStore({
    ...QUIET_LEAGUE,
    loadCurrentSnapshot: async () => {
      throw new Error("The league answered 503");
    },
  });
  const clock = { now: NOW };
  const store = new SeasonStore(context.ctx, {}, { now: () => clock.now });
  context.ctx.acceptWebSocket({ send: () => {} });

  const waits = [];
  for (let attempt = 0; attempt < 6; attempt += 1) {
    await store.alarm();
    const alarmAt = await context.ctx.storage.getAlarm();
    waits.push(alarmAt - clock.now);
    clock.now = alarmAt;
  }

  assert.deepEqual(waits, [30e3, 60e3, 2 * 60e3, 5 * 60e3, 10 * 60e3, 10 * 60e3]);
  assert.deepEqual(await context.ctx.storage.get("live/status"), {
    at: "2026-09-30T20:00:00.000Z",
    detail: "The league answered 503",
    error: "upstream_error",
    write: "",
  });
});

const MINUTE_MS = 60 * 1000;

/**
 * A store with the clock at `clock.now`, and pages that open through `openPage`.
 * @param {Partial<typeof QUIET_LEAGUE>} league
 */
function createWatchedStore(league) {
  const context = createDurableObjectContext();
  const SeasonStore = createSeasonStore({ ...QUIET_LEAGUE, ...league });
  const clock = { now: NOW };
  /** @type {any[][]} what each page's socket heard, in the order the pages opened */
  const heard = [];
  const openSocket = (ctx) => {
    const messages = [];
    heard.push(messages);
    const socket = { send: (message) => messages.push(JSON.parse(message)) };
    ctx.acceptWebSocket(socket);
    return { socket, response: new Response(null) };
  };
  const store = new SeasonStore(context.ctx, {}, { now: () => clock.now, openSocket });
  const openPage = () =>
    store.fetch(new Request(`${ORIGIN}/watch`, { headers: { upgrade: "websocket" } }));
  return { context, clock, store, openPage, heard };
}

test("with no page open, a store updates at most every fifty seconds", async () => {
  const { context, clock, store, openPage } = createWatchedStore({ choosePollDelay: () => 15_000 });

  await store.alarm();
  assert.equal(context.alarm.at, NOW + 50_000);

  await openPage();
  await fireNextAlarm(store, context, clock);
  assert.equal(context.alarm.at, clock.now + 15_000);
});

test("a page that opens brings the next update to when an open page would have had it", async () => {
  const { context, clock, store, openPage } = createWatchedStore({
    choosePollDelay: () => 15_000,
  });
  await store.alarm();

  clock.now = NOW + 5_000;
  await openPage();
  assert.equal(context.alarm.at, NOW + 15_000);
});

test("a page that opens has the season updated once it's fifteen minutes old", async () => {
  for (const [openedAfter, updatedAfter] of [
    [5 * MINUTE_MS, 15 * MINUTE_MS],
    [20 * MINUTE_MS, 20 * MINUTE_MS],
  ]) {
    const { context, clock, store, openPage } = createWatchedStore({
      choosePollDelay: () => 24 * 60 * MINUTE_MS,
    });
    await store.alarm();

    clock.now = NOW + openedAfter;
    await openPage();
    assert.equal(context.alarm.at, NOW + updatedAfter);
  }
});

test("a page that opens as its update comes due hears it's coming, and hears when it's done, though nothing changed", async () => {
  const { context, clock, store, openPage, heard } = createWatchedStore({
    choosePollDelay: () => 15_000,
  });
  await store.alarm();

  clock.now = NOW + 20_000;
  await openPage();
  assert.deepEqual(heard[0], [{ updating: true }]);

  await fireNextAlarm(store, context, clock);
  assert.deepEqual(heard[0], [{ updating: true }, { updating: false }]);
});

test("a page that opens as its update comes due hears what the update saves before it hears the update is done", async () => {
  const { context, clock, store, openPage, heard } = createWatchedStore({
    choosePollDelay: () => 15_000,
    saveSnapshot: async (docs) => {
      await docs.write("seasons/2026", { inning: clock.now });
    },
  });
  await store.alarm();

  clock.now = NOW + 20_000;
  await openPage();
  await fireNextAlarm(store, context, clock);

  assert.deepEqual(
    heard[0].map((message) => message.path ?? message.updating),
    [true, "seasons/2026", false],
  );
});

test("a page that opens before its update comes due hears none is coming", async () => {
  const { clock, store, openPage, heard } = createWatchedStore({ choosePollDelay: () => 15_000 });
  await store.alarm();

  clock.now = NOW + 5_000;
  await openPage();
  assert.deepEqual(heard[0], [{ updating: false }]);
});

test("a page that opens after a deploy hears the season's update is coming", async () => {
  const { context, clock, store, openPage, heard } = createWatchedStore({
    choosePollDelay: () => 15_000,
  });
  await store.alarm();
  await context.ctx.storage.put("poll:schedule", {
    ...(await context.ctx.storage.get("poll:schedule")),
    release: "abc1234",
  });

  clock.now = NOW + 5_000;
  await openPage();
  assert.deepEqual(heard[0], [{ updating: true }]);
});

test("a page that opens while the league isn't answering still waits out the retry", async () => {
  const { context, clock, store, openPage } = createWatchedStore({
    loadCurrentSnapshot: async () => {
      throw new Error("The league answered 503");
    },
  });
  await store.alarm();
  assert.equal(context.alarm.at, NOW + 50_000);

  clock.now = NOW + 10_000;
  await openPage();
  assert.equal(context.alarm.at, NOW + 30_000);
});

test("a store answers a page's close, so the socket stops counting as an open page", () => {
  const { store } = createWatchedStore({});
  let closes = 0;
  store.webSocketClose({
    close: () => {
      closes += 1;
    },
  });
  assert.equal(closes, 1);
});

/**
 * A page's socket, as the store sees it, keeping what the page said it watches and the path of each
 * document pushed to it.
 */
function createPageSocket() {
  const sent = [];
  let attachment = null;
  return {
    sent,
    send: (message) => {
      const { path } = JSON.parse(message);
      if (path) sent.push(path);
    },
    serializeAttachment: (value) => {
      attachment = structuredClone(value);
    },
    deserializeAttachment: () => attachment,
  };
}

test("a page that says what it watches hears only of changes to those documents", async () => {
  const context = createDurableObjectContext();
  const SeasonStore = createSeasonStore(QUIET_LEAGUE);
  const store = new SeasonStore(context.ctx, {});
  const watching = createPageSocket();
  const unsaid = createPageSocket();
  context.ctx.acceptWebSocket(watching);
  context.ctx.acceptWebSocket(unsaid);

  store.webSocketMessage(
    watching,
    JSON.stringify({ watching: ["seasons/2026", "readings-2026/"] }),
  );
  store.webSocketMessage(watching, JSON.stringify({ watching: ["not a path!"] }));
  store.webSocketMessage(watching, "not JSON");
  for (const path of ["seasons/2026", "readings-2026/2026-09-30-01", "standings/2026"])
    await store.docs.write(path, { year: 2026 });

  assert.deepEqual(watching.sent, ["seasons/2026", "readings-2026/2026-09-30-01"]);
  assert.deepEqual(unsaid.sent, ["seasons/2026", "readings-2026/2026-09-30-01", "standings/2026"]);
});

test("a bare collection name cannot replace a page's document watches", async () => {
  const context = createDurableObjectContext();
  const SeasonStore = createSeasonStore(QUIET_LEAGUE);
  const store = new SeasonStore(context.ctx, {});
  const page = createPageSocket();
  context.ctx.acceptWebSocket(page);
  store.webSocketMessage(page, JSON.stringify({ watching: ["seasons/2026"] }));

  store.webSocketMessage(page, JSON.stringify({ watching: ["seasons"] }));

  assert.deepEqual(page.deserializeAttachment(), { watching: ["seasons/2026"] });
  await store.docs.write("seasons/2026", { year: 2026 });
  await store.docs.write("seasons/2027", { year: 2027 });
  assert.deepEqual(page.sent, ["seasons/2026"]);
});

test("a trailing slash watches a collection but cannot name an empty document id", async () => {
  const context = createDurableObjectContext();
  const SeasonStore = createSeasonStore(QUIET_LEAGUE);
  const store = new SeasonStore(context.ctx, {});
  const page = createPageSocket();
  context.ctx.acceptWebSocket(page);
  store.webSocketMessage(page, JSON.stringify({ watching: ["seasons/"] }));
  assert.deepEqual(page.deserializeAttachment(), { watching: ["seasons/"] });

  for (const year of [2026, 2027]) await store.docs.write(`seasons/${year}`, { year });
  await store.docs.write("standings/2026", { year: 2026 });
  assert.deepEqual(page.sent, ["seasons/2026", "seasons/2027"]);
  assert.equal((await store.fetch(new Request(`${ORIGIN}/store/seasons`))).status, 200);
  for (const method of ["GET", "PATCH"])
    assert.equal(
      (await store.fetch(new Request(`${ORIGIN}/store/seasons/`, { method }))).status,
      404,
    );
});

test("each update reads the details of the games pages have open, and saves them when they change", async () => {
  const context = createDurableObjectContext();
  const loads = [];
  const details = { 1: { score: 10 }, 2: { score: 20 } };
  const SeasonStore = createSeasonStore({ ...QUIET_LEAGUE, detailsCollection: "games" });
  const clock = { now: NOW };
  const store = new SeasonStore(
    context.ctx,
    {},
    {
      now: () => clock.now,
      loadDetails: async (id, snapshot, stored) => {
        loads.push({ id, season: snapshot.season, stored });
        return details[id];
      },
    },
  );
  const page = createPageSocket();
  context.ctx.acceptWebSocket(page);
  store.webSocketMessage(page, JSON.stringify({ watching: ["games/1", "seasons/2026"] }));

  await store.alarm();
  assert.deepEqual(loads, [{ id: "1", season: 2026, stored: null }]);
  assert.deepEqual(await context.ctx.storage.get("games/1"), { score: 10 });
  assert.deepEqual(page.sent, ["games/1"]);

  await fireNextAlarm(store, context, clock);
  assert.deepEqual(loads[1].stored, { score: 10 });
  assert.deepEqual(page.sent, ["games/1"]);
});

test("a slow read of a game's details never overwrites a field saved while it ran", async () => {
  const context = createDurableObjectContext();
  const { promise: started, resolve: announceRead } = createDeferred();
  const { promise: held, resolve: releaseRead } = createDeferred();
  const SeasonStore = createSeasonStore({
    ...QUIET_LEAGUE,
    detailsCollection: "games",
    detailFields: ["boxScore", "lead"],
  });
  const store = new SeasonStore(
    context.ctx,
    {},
    {
      now: () => NOW,
      loadDetails: async (id, snapshot, stored) => {
        announceRead();
        await held;
        return { ...stored, boxScore: "final", lead: "old" };
      },
    },
  );
  context.stored.set("games/1", { boxScore: "live", lead: "old" });
  const page = createPageSocket();
  context.ctx.acceptWebSocket(page);
  store.webSocketMessage(page, JSON.stringify({ watching: ["games/1"] }));

  const updating = store.alarm();
  await started;
  await store.updateDoc("games/1", (latest) => ({ ...latest, lead: "new" }));
  releaseRead();
  await updating;

  assert.deepEqual(await context.ctx.storage.get("games/1"), { boxScore: "final", lead: "new" });
});

test("a game's details that fail to load leave the saved ones and don't hold up the update", async () => {
  const context = createDurableObjectContext();
  const SeasonStore = createSeasonStore({ ...QUIET_LEAGUE, detailsCollection: "games" });
  const store = new SeasonStore(
    context.ctx,
    {},
    {
      now: () => NOW,
      loadDetails: async () => {
        throw new Error("The league answered 503");
      },
    },
  );
  context.stored.set("games/1", { score: 10 });
  const page = createPageSocket();
  context.ctx.acceptWebSocket(page);
  store.webSocketMessage(page, JSON.stringify({ watching: ["games/1"] }));
  const logged = mock.method(console, "error", () => {});

  await store.alarm();

  logged.mock.restore();
  assert.deepEqual(await context.ctx.storage.get("games/1"), { score: 10 });
  assert.equal(await context.ctx.storage.getAlarm(), NOW + 60_000);
});

test("a store saves which season is current, and saves it again only when it changes", async () => {
  const context = createDurableObjectContext();
  let season = 2026;
  const SeasonStore = createSeasonStore({
    ...QUIET_LEAGUE,
    loadCurrentSnapshot: async () => ({ season }),
  });
  const clock = { now: NOW };
  const store = new SeasonStore(context.ctx, {}, { now: () => clock.now });
  const page = createPageSocket();
  context.ctx.acceptWebSocket(page);

  await store.alarm();
  await fireNextAlarm(store, context, clock);
  season = 2027;
  await fireNextAlarm(store, context, clock);

  assert.deepEqual(await context.ctx.storage.get("live/current"), { season: 2027 });
  assert.deepEqual(
    page.sent.filter((path) => path === "live/current"),
    ["live/current", "live/current"],
  );
});

test("a store never steps back from the season it says is current, as when a feed fails for an update", async () => {
  const context = createDurableObjectContext();
  let season = 2027;
  const loaded = [];
  const SeasonStore = createSeasonStore({
    ...QUIET_LEAGUE,
    loadCurrentSnapshot: (load) => load(season),
  });
  const clock = { now: NOW };
  const store = new SeasonStore(
    context.ctx,
    {},
    {
      now: () => clock.now,
      createLoadSnapshot: () => async (year) => {
        loaded.push(year);
        return { season: year };
      },
    },
  );

  await store.alarm();
  season = 2026;
  await fireNextAlarm(store, context, clock);

  assert.deepEqual(await context.ctx.storage.get("live/current"), { season: 2027 });
  assert.deepEqual(loaded, [2027, 2026, 2027]);
});

for (const kept of [2028, 2029])
  test(`a store kept on ${kept}, more than a year ahead of the calendar, steps back to the season its league names`, async () => {
    const context = createDurableObjectContext();
    await context.ctx.storage.put("live/current", { season: kept });
    const loaded = [];
    const SeasonStore = createSeasonStore({
      ...QUIET_LEAGUE,
      loadCurrentSnapshot: (load) => load(2026),
    });
    const store = new SeasonStore(
      context.ctx,
      {},
      {
        now: () => NOW,
        createLoadSnapshot: () => async (year) => {
          loaded.push(year);
          return { season: year };
        },
      },
    );

    await store.alarm();

    assert.deepEqual(await context.ctx.storage.get("live/current"), { season: 2026 });
    assert.deepEqual(loaded, [2026]);
  });

test("a league reads through the fetch it's handed, and keeps what it reads in the store's storage, under keys its paths can't name", async () => {
  const context = createDurableObjectContext();
  const SeasonStore = createSeasonStore({
    ...QUIET_LEAGUE,
    createLoadSnapshot: (storage, fetchImpl, readDoc) => async () => {
      assert.deepEqual(await readDoc("news/cards"), { cards: [] });
      const answer = await (await fetchImpl("https://league.example/standings")).json();
      await storage.put("standings", answer);
      await storage.put("old-standings", answer);
      await storage.delete("old-standings");
      return storage.get("standings");
    },
  });
  /** @param {string} who */
  const createFetch = (who) => {
    const reads = [];
    /** @type {typeof fetch} */
    const fetchImpl = async (url) => {
      reads.push(String(url));
      return Response.json({ readBy: who });
    };
    return { reads, fetchImpl };
  };
  const storeFetch = createFetch("store");
  const store = new SeasonStore(context.ctx, {}, { fetchImpl: storeFetch.fetchImpl });

  await store.docs.write("news/cards", { cards: [] });
  assert.deepEqual(await store.loadSnapshot(2026), { readBy: "store" });
  assert.deepEqual(storeFetch.reads, ["https://league.example/standings"]);
  assert.deepEqual(await context.ctx.storage.get("feed:standings"), { readBy: "store" });
  assert.equal(context.stored.has("feed:old-standings"), false);

  const runFetch = createFetch("run");
  assert.deepEqual(await store.createLoadSnapshot(runFetch.fetchImpl)(2026), { readBy: "run" });
  assert.deepEqual(runFetch.reads, ["https://league.example/standings"]);
  assert.equal(storeFetch.reads.length, 1);
});

/**
 * A league whose news job runs every fifteen minutes, and holds each run open until `finishRun`.
 * @param {object[]} contexts each run's context, as the job gets it
 */
function createJobLeague(contexts) {
  /** @type {(value?: unknown) => void} */
  let finishRun = () => {};
  const job = {
    chooseDelay: () => 15 * MINUTE_MS,
    updateStore: (context) => {
      contexts.push(context);
      return new Promise((resolve) => {
        finishRun = resolve;
      });
    },
  };
  return { league: { ...QUIET_LEAGUE, backgroundJobs: { news: job } }, finish: () => finishRun() };
}

test("a background job runs beside the season's update, and the alarm wakes for whichever is due first", async () => {
  const context = createDurableObjectContext();
  const contexts = [];
  let seasonUpdates = 0;
  const { league, finish } = createJobLeague(contexts);
  const SeasonStore = createSeasonStore({
    ...league,
    loadCurrentSnapshot: async () => {
      seasonUpdates += 1;
      return { season: 2026 };
    },
    choosePollDelay: () => 60 * MINUTE_MS,
  });
  const clock = { now: NOW };
  const env = { CLAUDE: createClaudeService({ ANTHROPIC_API_KEY: "test-key" }) };
  const store = new SeasonStore(context.ctx, env, { now: () => clock.now });

  await store.alarm();
  assert.equal(contexts.length, 1);
  assert.equal(contexts[0].env, env);
  assert.equal(contexts[0].createLoadSnapshot, store.createLoadSnapshot);
  const requests = store.requestCount;
  assert.deepEqual(await contexts[0].claude.readConfig(), { configured: true });
  assert.equal(store.requestCount, requests + 1);
  assert.equal(seasonUpdates, 1);
  assert.equal(await context.ctx.storage.getAlarm(), NOW + 15 * MINUTE_MS);

  finish();
  await store.jobRuns.get("news");
  await fireNextAlarm(store, context, clock);
  assert.equal(contexts.length, 2);
  assert.equal(seasonUpdates, 1);
  assert.equal(await context.ctx.storage.getAlarm(), NOW + 30 * MINUTE_MS);
});

test("a job still running when it's due again isn't started twice, and doesn't hold up the season", async () => {
  const context = createDurableObjectContext();
  const contexts = [];
  let seasonUpdates = 0;
  const { league } = createJobLeague(contexts);
  const SeasonStore = createSeasonStore({
    ...league,
    loadCurrentSnapshot: async () => {
      seasonUpdates += 1;
      return { season: 2026 };
    },
    choosePollDelay: () => 15 * MINUTE_MS,
  });
  const clock = { now: NOW };
  const store = new SeasonStore(context.ctx, {}, { now: () => clock.now });

  await store.alarm();
  await fireNextAlarm(store, context, clock);

  assert.equal(contexts.length, 1);
  assert.equal(seasonUpdates, 2);
});

test("a job's run lost with the store, as when a deploy restarts it, runs again at the store's next alarm rather than at its next turn", async () => {
  const context = createDurableObjectContext();
  const contexts = [];
  const { league, finish } = createJobLeague(contexts);
  const SeasonStore = createSeasonStore({ ...league, choosePollDelay: () => MINUTE_MS });
  const clock = { now: NOW };
  await new SeasonStore(context.ctx, {}, { now: () => clock.now }).alarm();

  const restarted = new SeasonStore(context.ctx, {}, { now: () => clock.now });
  await fireNextAlarm(restarted, context, clock);
  assert.equal(contexts.length, 2);

  finish();
  await restarted.jobRuns.get("news");
  await fireNextAlarm(restarted, context, clock);
  assert.equal(contexts.length, 2);
});

test("a run lost again as it ran for one lost before waits for the job's next turn", async () => {
  const context = createDurableObjectContext();
  const contexts = [];
  const { league } = createJobLeague(contexts);
  const SeasonStore = createSeasonStore({ ...league, choosePollDelay: () => MINUTE_MS });
  const clock = { now: NOW };
  const restart = () => new SeasonStore(context.ctx, {}, { now: () => clock.now });
  await restart().alarm();
  await fireNextAlarm(restart(), context, clock);
  assert.equal(contexts.length, 2);

  const third = restart();
  await fireNextAlarm(third, context, clock);
  await fireNextAlarm(third, context, clock);
  assert.equal(contexts.length, 2);

  clock.now = NOW + 16 * MINUTE_MS;
  await third.alarm();
  assert.equal(contexts.length, 3);
});

test("an alarm whose storage fails is set again for a retry", async (t) => {
  const context = createDurableObjectContext();
  const logged = t.mock.method(console, "error", () => {});
  const SeasonStore = createSeasonStore(QUIET_LEAGUE);
  const store = new SeasonStore(context.ctx, {}, { now: () => NOW });
  const { get } = context.ctx.storage;
  context.ctx.storage.get = async () => {
    throw new Error("Storage is down");
  };

  await store.alarm();

  context.ctx.storage.get = get;
  assert.equal(await context.ctx.storage.getAlarm(), NOW + 30_000);
  assert.match(String(logged.mock.calls[0].arguments[0]), /alarm failed: .*Storage is down/);
});

test("a job that fails is logged, and runs again when it's next due", async (t) => {
  const context = createDurableObjectContext();
  const logged = t.mock.method(console, "error", () => {});
  let runs = 0;
  const SeasonStore = createSeasonStore({
    ...QUIET_LEAGUE,
    backgroundJobs: {
      news: {
        chooseDelay: () => 15 * MINUTE_MS,
        updateStore: async () => {
          runs += 1;
          throw new Error("Claude answered 529");
        },
      },
    },
  });
  const clock = { now: NOW };
  const store = new SeasonStore(context.ctx, {}, { now: () => clock.now });

  await store.alarm();
  await store.jobRuns.get("news");
  clock.now = NOW + 15 * MINUTE_MS;
  await store.alarm();
  await store.jobRuns.get("news");

  assert.equal(runs, 2);
  assert.match(
    String(logged.mock.calls[0].arguments[0]),
    /The news job failed: .*Claude answered 529/,
  );
});

test("a job keeps what it saves under keys the store's paths can't name, and writes documents pages read", async () => {
  const context = createDurableObjectContext();
  const SeasonStore = createSeasonStore({
    ...QUIET_LEAGUE,
    backgroundJobs: {
      news: {
        chooseDelay: () => 15 * MINUTE_MS,
        updateStore: async ({ storage, docs }) => {
          await storage.put("story:a", { title: "A" });
          await storage.put("story:b", { title: "B" });
          await storage.put("other", 1);
          const stories = await storage.list("story:");
          await docs.write("news/count", { count: stories.size, keys: [...stories.keys()] });
        },
      },
    },
  });
  const store = new SeasonStore(context.ctx, {}, { now: () => NOW });

  await store.alarm();
  await store.jobRuns.get("news");

  assert.deepEqual(await context.ctx.storage.get("job:news:story:a"), { title: "A" });
  assert.deepEqual(await context.ctx.storage.get("news/count"), {
    count: 2,
    keys: ["story:a", "story:b"],
  });
});

test("changes to one document, as from the season's update and a job, run one at a time, each from what the one before left", async () => {
  const context = createDurableObjectContext();
  const SeasonStore = createSeasonStore(QUIET_LEAGUE);
  const store = new SeasonStore(context.ctx, {}, { now: () => NOW });
  await store.docs.write("seasons/2026", { year: 2026 });

  await Promise.all([
    store.docs.update("seasons/2026", (doc) => ({ ...doc, games: [] })),
    assert.rejects(
      store.docs.update("seasons/2026", () => {
        throw new Error("A change that fails");
      }),
    ),
    store.docs.update("seasons/2026", () => null),
    store.docs.update("seasons/2026", (doc) => ({ ...doc, leaders: [] })),
  ]);

  assert.deepEqual(await context.ctx.storage.get("seasons/2026"), {
    games: [],
    leaders: [],
    year: 2026,
  });
});

test("a page that opens starts a job a deploy added, rather than waiting for the alarm already set", async () => {
  const context = createDurableObjectContext();
  const contexts = [];
  const { league } = createJobLeague(contexts);
  const SeasonStore = createSeasonStore(league);
  await context.ctx.storage.setAlarm(NOW + 3 * 60 * MINUTE_MS);
  const store = new SeasonStore(context.ctx, {}, { now: () => NOW });

  await store.fetch(new Request(`${ORIGIN}/store/seasons/2026`));

  assert.equal(await context.ctx.storage.getAlarm(), NOW);
});

test("a page that opens leaves the alarm alone once every job has run", async () => {
  const context = createDurableObjectContext();
  const { league } = createJobLeague([]);
  const SeasonStore = createSeasonStore(league);
  await context.ctx.storage.setAlarm(NOW + 3 * 60 * MINUTE_MS);
  await context.ctx.storage.put("job-due:news", NOW + 10 * MINUTE_MS);
  const store = new SeasonStore(context.ctx, {}, { now: () => NOW });

  await store.fetch(new Request(`${ORIGIN}/store/seasons/2026`));

  assert.equal(await context.ctx.storage.getAlarm(), NOW + 3 * 60 * MINUTE_MS);
});

/**
 * A store on the release named, whose last update was five minutes ago under `savedRelease`, with
 * the next due in three hours.
 * @param {{ release: string, savedRelease: string | undefined }} releases
 */
async function openStoreAfterUpdate({ release, savedRelease }) {
  const context = createDurableObjectContext();
  const updates = { count: 0 };
  const SeasonStore = createSeasonStore({
    ...QUIET_LEAGUE,
    release,
    loadCurrentSnapshot: async () => {
      updates.count += 1;
      return { season: 2026 };
    },
  });
  const dueAt = NOW + 3 * 60 * MINUTE_MS;
  await context.ctx.storage.put("poll:schedule", {
    at: NOW - 5 * MINUTE_MS,
    delay: 3 * 60 * MINUTE_MS,
    dueAt,
    ...(savedRelease === undefined ? {} : { release: savedRelease }),
  });
  await context.ctx.storage.setAlarm(dueAt);
  const store = new SeasonStore(context.ctx, {}, { now: () => NOW });
  await store.fetch(new Request(`${ORIGIN}/store/seasons/2026`));
  return { context, store, updates, dueAt };
}

test("a page that opens after a deploy has the season updated at once, rather than on the last release's schedule", async () => {
  for (const savedRelease of ["earlier-commit", undefined]) {
    const { context, store, updates } = await openStoreAfterUpdate({
      release: "new-commit",
      savedRelease,
    });
    assert.equal(await context.ctx.storage.getAlarm(), NOW, String(savedRelease));

    await store.alarm();
    assert.equal(updates.count, 1, String(savedRelease));
    assert.equal((await context.ctx.storage.get("poll:schedule")).release, "new-commit");
  }
});

test("a page that opens on the release that last updated the season keeps its schedule", async () => {
  const { context, store, updates, dueAt } = await openStoreAfterUpdate({
    release: "new-commit",
    savedRelease: "new-commit",
  });
  assert.equal(await context.ctx.storage.getAlarm(), dueAt);

  await store.alarm();
  assert.equal(updates.count, 0);
});

test("store-owned detail reads count concurrently without a writable HTTP endpoint", async () => {
  const context = createDurableObjectContext();
  let countLeagueRead;
  const SeasonStore = createSeasonStore({
    ...QUIET_LEAGUE,
    createReadDetail: (detailContext) => {
      countLeagueRead = detailContext.countLeagueRead;
      return async () => null;
    },
  });
  const store = new SeasonStore(context.ctx, {}, { now: () => NOW });
  await Promise.all(Array.from({ length: 5 }, () => countLeagueRead("players")));
  assert.equal(await store.createJobStorage("players").get(nameCountKey(LEAGUE_READS_COUNT)), 5);
  for (const method of ["GET", "POST"]) {
    const response = await store.fetch(
      new Request(`${ORIGIN}/count/players/${LEAGUE_READS_COUNT}`, { method }),
    );
    assert.equal(response.status, method === "GET" ? 404 : 405);
  }
  assert.equal(await store.createJobStorage("players").get(nameCountKey(LEAGUE_READS_COUNT)), 5);
});

test("a saved reminder wakes a sleeping store before the three-hour season poll, surviving a restart", async () => {
  const context = createDurableObjectContext();
  const clock = { now: NOW };
  const reads = [];
  const sends = [];
  const game = {
    id: "123",
    season: 2026,
    away: "Away",
    home: "Home",
    start: NOW + 2 * 60 * 60_000,
    networks: ["FOX"],
  };
  let jobs = 0;
  const league = {
    ...QUIET_LEAGUE,
    loadCurrentSnapshot: (load) => load(2026),
    listReminderGames: (snapshot) => snapshot.games,
    choosePollDelay: () => 3 * 60 * 60_000,
    backgroundJobs: {
      news: {
        chooseDelay: () => 24 * 60 * 60_000,
        updateStore: async () => {
          jobs++;
        },
      },
    },
  };
  const SeasonStore = createSeasonStore(league);
  const options = {
    now: () => clock.now,
    createLoadSnapshot: () => async (season, settings) => {
      reads.push(settings?.verify ?? false);
      return { season, games: [game] };
    },
    fetchImpl: async (url, init) => {
      sends.push(init);
      return new Response(null, { status: 201 });
    },
  };
  let store = new SeasonStore(context.ctx, STORE_ENV, options);
  const { createBrowserKeys } = await import("./push-reader.js");
  const keys = await createBrowserKeys();
  const response = await store.fetch(
    new Request(`${ORIGIN}/push/subscription`, {
      method: "PUT",
      body: JSON.stringify({
        endpoint: "https://web.push.apple.com/reminder",
        keys,
        preferences: { updates: false, reminders: true, minutes: 60, timeZone: "America/New_York" },
      }),
    }),
  );
  assert.equal(response.status, 204);
  await store.alarm();
  assert.deepEqual(reads, [false]);
  assert.equal(await context.ctx.storage.getAlarm(), game.start - 60 * 60_000 - 30_000);
  store = new SeasonStore(context.ctx, STORE_ENV, options);
  await fireNextAlarm(store, context, clock);
  assert.deepEqual(reads, [false, true]);
  assert.equal(sends.length, 0);
  assert.equal(jobs, 1);
  assert.equal(await context.ctx.storage.getAlarm(), game.start - 60 * 60_000);
  await fireNextAlarm(store, context, clock);
  assert.equal(sends.length, 1);
  assert.equal(jobs, 1);
  assert.deepEqual(reads, [false, true]);
  assert.equal(await context.ctx.storage.getAlarm(), NOW + 3 * 60 * 60_000);
});

test("a reminder verification that discovers an update still delivers existing alerts", async () => {
  const context = createDurableObjectContext();
  let newest = 0;
  const sent = [];
  const SeasonStore = createSeasonStore({
    ...QUIET_LEAGUE,
    loadCurrentSnapshot: async () => ({ season: 2026, newest: ++newest }),
    readUpdates: async (docs) => (await docs.read("updates/latest"))?.newest ?? 0,
    saveSnapshot: async (docs, snapshot) =>
      docs.write("updates/latest", { newest: snapshot.newest }),
    listNotifications: ({ before, after }) =>
      after > before ? [{ title: "Final", tag: `final:${after}` }] : [],
    listReminderGames: () => [],
  });
  const store = new SeasonStore(context.ctx, STORE_ENV, {
    now: () => NOW,
    fetchImpl: async (url, init) => {
      sent.push(init);
      return new Response(null, { status: 201 });
    },
  });
  const { createBrowserKeys } = await import("./push-reader.js");
  const keys = await createBrowserKeys();
  await store.fetch(
    new Request(`${ORIGIN}/push/subscription`, {
      method: "PUT",
      body: JSON.stringify({ endpoint: "https://web.push.apple.com/alerts", keys }),
    }),
  );
  await store.recordFailure({ error: "upstream_error", detail: "Earlier failure" });
  await store.recordFailure({ write: "Earlier write failure" });
  await store.verifyReminderGames();
  assert.equal(sent.length, 1);
  assert.equal(store.failures, 0);
  assert.deepEqual(await store.docs.read("live/status"), {
    at: new Date(NOW).toISOString(),
    error: "",
    detail: "",
    write: "",
  });
});

for (const failure of ["throws", "lists no games"]) {
  test(`a reminder verification that ${failure} leaves the last update's season, status, and feeds as they are`, async () => {
    const context = createDurableObjectContext();
    const game = {
      id: "123",
      season: 2026,
      away: "Away",
      home: "Home",
      start: NOW + 2 * 60 * 60_000,
      networks: ["FOX"],
    };
    const SeasonStore = createSeasonStore({
      ...QUIET_LEAGUE,
      loadCurrentSnapshot: (load) => load(2026),
      saveSnapshot: async (docs, snapshot) => docs.write("seasons/2026", { games: snapshot.games }),
      describeSnapshotStatus: (snapshot) => ({ error: snapshot.games ? "" : "feeds_missing" }),
      listReminderGames: (snapshot) => snapshot.games,
    });
    const store = new SeasonStore(
      context.ctx,
      {},
      {
        now: () => NOW,
        createLoadSnapshot: () => async (season, settings) => {
          if (!settings?.verify) return { season, games: [game] };
          if (failure === "throws") throw new Error("Schedule answered HTML");
          return { season, games: null, failures: { schedule: "Schedule answered HTML" } };
        },
      },
    );
    await store.updateSeason();
    const saved = {
      season: await store.docs.read("seasons/2026"),
      status: await store.docs.read("live/status"),
      feeds: await store.docs.read("live/feeds"),
    };
    await store.reminders.saveGames([game], true);
    await store.verifyReminderGames();
    assert.deepEqual(
      {
        season: await store.docs.read("seasons/2026"),
        status: await store.docs.read("live/status"),
        feeds: await store.docs.read("live/feeds"),
      },
      saved,
    );
    assert.equal(store.failures, 0);
    assert.equal((await context.ctx.storage.get("push:reminder-games")).verifiedAt, null);
  });
}

for (const failure of ["read", "write"]) {
  test(`a failed season ${failure} invalidates recently verified reminder facts instead of delivering them`, async () => {
    const context = createDurableObjectContext();
    const clock = { now: NOW };
    const sent = [];
    const game = {
      id: "123",
      season: 2026,
      away: "Away",
      home: "Home",
      start: NOW + 2 * 60 * 60_000,
      networks: ["FOX"],
    };
    const SeasonStore = createSeasonStore({
      ...QUIET_LEAGUE,
      loadCurrentSnapshot: async () => {
        if (failure === "read") throw new Error("Source down");
        return { season: 2026 };
      },
      saveSnapshot: async () => {
        if (failure === "write") throw new Error("Write failed");
      },
      listReminderGames: () => [game],
    });
    const store = new SeasonStore(context.ctx, STORE_ENV, {
      now: () => clock.now,
      fetchImpl: async (url, init) => {
        sent.push(init);
        return new Response(null, { status: 201 });
      },
    });
    const { createBrowserKeys } = await import("./push-reader.js");
    const keys = await createBrowserKeys();
    await store.fetch(
      new Request(`${ORIGIN}/push/subscription`, {
        method: "PUT",
        body: JSON.stringify({
          endpoint: "https://web.push.apple.com/freshness",
          keys,
          preferences: {
            updates: false,
            reminders: true,
            minutes: 60,
            timeZone: "America/New_York",
          },
        }),
      }),
    );
    await store.reminders.saveGames([game]);
    clock.now = game.start - 60 * 60_000 - 30_000;
    await store.reminders.saveGames([game], true);
    clock.now += 30_000;
    await store.alarm();
    assert.equal(sent.length, 0);
  });
}

test("enabling reminders and changing their lead brings an existing three-hour alarm forward", async () => {
  const context = createDurableObjectContext();
  const game = {
    id: "123",
    season: 2026,
    away: "Away",
    home: "Home",
    start: NOW + 2 * 60 * 60_000,
    networks: [],
  };
  const SeasonStore = createSeasonStore({
    ...QUIET_LEAGUE,
    loadCurrentSnapshot: async () => ({ season: 2026, games: [game] }),
    listReminderGames: (snapshot) => snapshot.games,
    choosePollDelay: () => 3 * 60 * 60_000,
  });
  const store = new SeasonStore(context.ctx, STORE_ENV, { now: () => NOW });
  const { createBrowserKeys } = await import("./push-reader.js");
  const device = { endpoint: "https://web.push.apple.com/enable", keys: await createBrowserKeys() };
  const request = (path, method, body) =>
    store.fetch(new Request(`${ORIGIN}/push/${path}`, { method, body: JSON.stringify(body) }));
  await request("subscription", "PUT", device);
  await store.alarm();
  assert.equal(await context.ctx.storage.getAlarm(), NOW + 3 * 60 * 60_000);
  const initial = await (await request("preferences", "POST", device)).json();
  const enabled = await (
    await request("preferences", "PUT", {
      ...device,
      revision: initial.revision,
      preferences: { ...initial.preferences, reminders: true, minutes: 10 },
    })
  ).json();
  assert.equal(await context.ctx.storage.getAlarm(), game.start - 10 * 60_000 - 30_000);
  await request("preferences", "PUT", {
    ...device,
    revision: enabled.revision,
    preferences: { ...enabled.preferences, minutes: 60 },
  });
  assert.equal(await context.ctx.storage.getAlarm(), game.start - 60 * 60_000 - 30_000);
});

test("reading preferences and sending a test push do not replan device reminders", async () => {
  const context = createDurableObjectContext();
  const SeasonStore = createSeasonStore(QUIET_LEAGUE);
  const store = new SeasonStore(context.ctx, STORE_ENV, {
    now: () => NOW,
    fetchImpl: async () => new Response(null, { status: 201 }),
  });
  const { createBrowserKeys } = await import("./push-reader.js");
  const device = { endpoint: "https://web.push.apple.com/read", keys: await createBrowserKeys() };
  await store.fetch(
    new Request(`${ORIGIN}/push/subscription`, { method: "PUT", body: JSON.stringify(device) }),
  );
  let plans = 0;
  store.reminders.refreshDevices = async () => {
    plans++;
  };
  for (const path of ["preferences", "test"]) {
    const response = await store.fetch(
      new Request(`${ORIGIN}/push/${path}`, { method: "POST", body: JSON.stringify(device) }),
    );
    assert.equal(response.ok, true);
  }
  assert.equal(plans, 0);
});

test("a new alarm cancels an older history continuation before it can fetch beside live work", async () => {
  const context = createDurableObjectContext();
  const clock = { now: NOW };
  const { promise: started, resolve: announceHistory } = createDeferred();
  const { promise: held, resolve: releaseHistory } = createDeferred();
  const reads = [];
  let historyRuns = 0;
  const SeasonStore = createSeasonStore({
    ...QUIET_LEAGUE,
    backgroundJobs: {
      history: {
        chooseDelay: () => 1000,
        updateStore: async ({ fetchImpl }) => {
          await fetchImpl("https://example.com/live");
        },
        updateHistory: async ({ fetchImpl }) => {
          const invocation = ++historyRuns;
          await fetchImpl(`https://example.com/history-${invocation}-first`);
          announceHistory();
          await held;
          await fetchImpl(`https://example.com/history-${invocation}-second`);
        },
      },
    },
  });
  const store = new SeasonStore(
    context.ctx,
    {},
    {
      now: () => clock.now,
      fetchImpl: async (url) => {
        reads.push(String(url));
        return new Response("{}");
      },
    },
  );
  await store.alarm();
  await started;
  clock.now += 1000;
  await store.alarm();
  releaseHistory();
  await store.historyRun;
  assert.deepEqual(reads, [
    "https://example.com/live",
    "https://example.com/history-1-first",
    "https://example.com/live",
    "https://example.com/history-2-first",
    "https://example.com/history-2-second",
  ]);
});

test("a slow live read of a game's details leaves a box score saved while it ran", async () => {
  const context = createDurableObjectContext();
  const { promise: started, resolve: announceRead } = createDeferred();
  const { promise: held, resolve: releaseRead } = createDeferred();
  const SeasonStore = createSeasonStore({
    ...QUIET_LEAGUE,
    detailsCollection: "games",
    detailFields: ["boxScore", "lead"],
  });
  const store = new SeasonStore(
    context.ctx,
    {},
    {
      now: () => NOW,
      loadDetails: async (id, snapshot, stored) => {
        announceRead();
        await held;
        return { ...stored, boxScore: "live 2" };
      },
    },
  );
  context.stored.set("games/1", { boxScore: "live", lead: "old" });
  const page = createPageSocket();
  context.ctx.acceptWebSocket(page);
  store.webSocketMessage(page, JSON.stringify({ watching: ["games/1"] }));

  const updating = store.alarm();
  await started;
  await store.updateDoc("games/1", (latest) => ({ ...latest, boxScore: "final" }));
  releaseRead();
  await updating;

  assert.deepEqual(await context.ctx.storage.get("games/1"), { boxScore: "final", lead: "old" });
});
