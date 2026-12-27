import { identityPolicy as mlbIdentityPolicy } from "../apps/mlb/worker/src/identity-policy.js";
import test from "node:test";
import assert from "node:assert/strict";
import { SeasonStore as MlbStore } from "../apps/mlb/worker/src/store.js";
import { SeasonStore as WnbaStore } from "../apps/wnba/worker/src/store.js";
import { identityPolicy } from "../apps/wnba/worker/src/identity-policy.js";
import { createIdentityDocuments } from "../shared/worker/identity-documents.js";
import { createSeasonStore } from "../shared/worker/season-store.js";
import {
  AUDIT_PACE,
  IDENTITY_AUDIT_VERSION,
  IDENTITY_WORK_PER_RUN,
  IDENTITY_WORK_PER_DAY,
  IDENTITY_WORK_INTERVAL_MS,
  createIdentityBackfill,
  EVIDENCE_READ_LIMIT,
  EVIDENCE_SOURCE_LIMIT,
  EVIDENCE_ALLOWANCE_CEILING,
} from "../shared/worker/identity-backfill.js";
import {
  createIdentityLookup,
  isIdentityEntityKey,
  isIdentityVendorKey,
  nameIdentityCandidatePrefix,
  nameIdentityModeKey,
  IDENTITY_CANDIDATE_PREFIX,
  IDENTITY_MIGRATION_KEY,
  IDENTITY_WORK_KEY,
  IDENTITY_BACKFILL_KEY,
  IDENTITY_COVERAGE_KEY,
} from "../shared/worker/identity.js";
import { isMintedId } from "../shared/page/store-path.js";
import { createDurableObjectContext } from "./durable-object-context.js";
import { createGame, nameStoredGameId } from "./identity-fixtures.js";
import { LEAGUE, LeagueStore } from "./league-store.js";

const MLB_PACE = mlbIdentityPolicy.auditPace;
const OPTIONAL_WORK_AT = Date.parse("2026-10-09T18:00:00Z");
const describeOptionalUnavailable = (reason, observedAt) => ({
  policy: "test-only",
  available: false,
  reason,
  observedAt,
});

function createMeasuredContext() {
  const context = createDurableObjectContext();
  const calls = { get: 0, put: 0, rows: 0, vendor: 0 };
  for (const method of ["get", "put"]) {
    const original = context.ctx.storage[method];
    context.ctx.storage[method] = async (...args) => {
      calls[method] += 1;
      return original(...args);
    };
  }
  const list = context.ctx.storage.list;
  context.ctx.storage.list = async (options) => {
    const entries = await list(options);
    calls.rows += entries.size;
    return entries;
  };
  const transaction = context.ctx.storage.transaction;
  context.ctx.storage.transaction = (callback) =>
    transaction((inner) =>
      callback({
        ...inner,
        get: async (key) => {
          calls.get += 1;
          return inner.get(key);
        },
        put: async (key, value) => {
          calls.put += 1;
          return inner.put(key, value);
        },
        list: async (options) => {
          const entries = await inner.list(options);
          calls.rows += entries.size;
          return entries;
        },
      }),
    );
  return {
    ...context,
    calls,
    options: {
      fetchImpl: async () => {
        calls.vendor += 1;
        throw new Error("Unexpected vendor request");
      },
    },
    resetCalls: () => {
      calls.get = 0;
      calls.put = 0;
      calls.rows = 0;
    },
  };
}

async function finishBackfill(store, limit = 1000) {
  for (let step = 0; step < limit; step += 1) {
    if ((await store.identities.readStatus()).backfill.complete) return;
    await store.identities.backfill(store.docs);
  }
  assert.fail("Backfill did not finish within its bounded steps");
}

for (const [app, Store, { perRun }] of /** @type {const} */ ([
  ["mlb", MlbStore, MLB_PACE],
  ["wnba", WnbaStore, AUDIT_PACE],
])) {
  test(`${app}: a thousand nested identities stay within each storage-work slice and resume across evictions`, async () => {
    const harness = createMeasuredContext();
    const ids = Array.from({ length: 1000 }, (_, index) => nameStoredGameId(app, index));
    harness.stored.set("seasons/2026", { year: 2026, games: ids.map(createGame) });
    let store = new Store(harness.ctx, {}, harness.options);
    await store.identities.backfill(store.docs);
    assert.ok(harness.calls.get < perRun * 12 + 30);
    assert.ok((await store.identities.readStatus()).players === 0);
    assert.ok((await store.identities.readStatus()).games <= perRun);
    assert.equal((await store.identities.readStatus()).checks.verified, false);
    let completed = false;
    for (let step = 0; step < 1000; step += 1) {
      if (step % 3 === 0) store = new Store(harness.ctx, {}, harness.options);
      harness.resetCalls();
      await store.identities.backfill(store.docs);
      assert.ok(harness.calls.get < perRun * 12 + 30, `step ${step}: ${harness.calls.get} reads`);
      assert.ok(harness.calls.rows <= perRun + 20);
      if ((await store.identities.readStatus()).backfill.complete) {
        completed = true;
        break;
      }
    }
    assert.equal(completed, true);
    const status = await store.identities.readStatus();
    assert.equal(status.games, ids.length);
    assert.equal(status.checks.verified, true);
    assert.deepEqual(
      harness.stored.get("seasons/2026").games.map((game) => game.id),
      ids,
    );
    assert.equal(harness.calls.vendor, 0);
  });
}

test("a concurrent writer's content and IDs survive and the interrupted pass verifies", async () => {
  const harness = createMeasuredContext();
  const key = "seasons/2026";
  harness.stored.set(key, {
    year: 2026,
    games: Array.from({ length: MLB_PACE.perRun * 3 }, (_, index) => createGame(index + 1)),
  });
  let store = new MlbStore(harness.ctx, {}, harness.options);
  await store.identities.backfill(store.docs);
  assert.ok(harness.stored.get("identity:backfill").pending.offset > 0);
  const changed = structuredClone(harness.stored.get(key));
  changed.games[0] = createGame("changed");
  changed.kept = "a concurrent writer's value";
  await store.docs.write(key, changed);
  store = new MlbStore(harness.ctx, {}, harness.options);
  await finishBackfill(store);
  assert.equal(await store.identities.lookup.read("game", "mlb", "changed"), "changed");
  assert.equal(harness.stored.get(key).kept, changed.kept);
  assert.equal(harness.stored.get(key).games[0].id, "changed");
  assert.equal((await store.identities.readStatus()).checks.verified, true);
  assert.equal(harness.calls.vendor, 0);
});

test("the durable optional-work allowance survives eviction, simultaneous calls and the next day", async () => {
  const harness = createMeasuredContext();
  let now = 0;
  const options = { ...harness.options, now: () => now };
  const first = new MlbStore(harness.ctx, {}, options);
  const second = new MlbStore(harness.ctx, {}, options);
  await Promise.all([first, second].map((store) => store.identities.backfillWhenDue(store.docs)));
  assert.equal(harness.stored.get("identity:work").used, MLB_PACE.perRun);
  now = -24 * 60 * 60 * 1000;
  await second.identities.backfillWhenDue(second.docs);
  assert.equal(harness.stored.get("identity:work").day, 0);
  assert.equal(harness.stored.get("identity:work").used, MLB_PACE.perRun);
  now = 0;
  const progress = structuredClone(harness.stored.get("identity:backfill"));
  await new MlbStore(harness.ctx, {}, options).identities.backfillWhenDue(first.docs);
  assert.deepEqual(harness.stored.get("identity:backfill"), progress);
  now = IDENTITY_WORK_INTERVAL_MS;
  harness.stored.set("identity:work", {
    day: 0,
    nextAt: now,
    used: MLB_PACE.perDay - MLB_PACE.perRun,
  });
  await first.identities.backfillWhenDue(first.docs);
  assert.equal(harness.stored.get("identity:work").used, MLB_PACE.perDay);
  const limited = structuredClone(harness.stored.get("identity:backfill"));
  now += IDENTITY_WORK_INTERVAL_MS;
  await second.identities.backfillWhenDue(second.docs);
  assert.deepEqual(harness.stored.get("identity:backfill"), limited);
  now = 24 * 60 * 60 * 1000;
  await second.identities.backfillWhenDue(second.docs);
  assert.equal(harness.stored.get("identity:work").day, 1);
  assert.equal(harness.stored.get("identity:work").used, MLB_PACE.perRun);
  assert.equal(harness.calls.vendor, 0);
});

test("a league's faster pace resumes a spent day's audit from its checkpoint", async () => {
  const pace = { perRun: AUDIT_PACE.perRun * 5, perDay: AUDIT_PACE.perDay * 5 };
  const harness = createMeasuredContext();
  let now = 0;
  const createStore = (auditPace) => {
    const Store = createSeasonStore({
      release: "example",
      ...LEAGUE,
      identity: { ...mlbIdentityPolicy, auditPace },
    });
    return new Store(harness.ctx, {}, { ...harness.options, now: () => now });
  };
  const games = Array.from({ length: pace.perRun * 2 }, (_, index) => createGame(index + 1));
  harness.stored.set("seasons/2026", { year: 2026, games });
  const shared = createStore(undefined);
  await shared.identities.backfillWhenDue(shared.docs);
  const { offset } = harness.stored.get(IDENTITY_BACKFILL_KEY).pending;
  assert.ok(offset > 0 && offset <= AUDIT_PACE.perRun);
  now += IDENTITY_WORK_INTERVAL_MS;
  harness.stored.set(IDENTITY_WORK_KEY, { day: 0, used: AUDIT_PACE.perDay, nextAt: now });
  await shared.identities.backfillWhenDue(shared.docs);
  assert.equal(harness.stored.get(IDENTITY_BACKFILL_KEY).pending.offset, offset);
  const faster = createStore(pace);
  await faster.identities.backfillWhenDue(faster.docs);
  const advanced = harness.stored.get(IDENTITY_BACKFILL_KEY).pending.offset - offset;
  assert.ok(advanced > AUDIT_PACE.perRun && advanced <= pace.perRun);
  assert.equal(harness.stored.get(IDENTITY_WORK_KEY).used, AUDIT_PACE.perDay + pace.perRun);
  const { allowance } = (await faster.identities.readStatus()).backfill;
  assert.equal(allowance.perRun, pace.perRun);
  assert.equal(allowance.dailyLimit, pace.perDay);
  assert.equal(allowance.remaining, pace.perDay - AUDIT_PACE.perDay - pace.perRun);
});

test("unrelated releases preserve current coverage while an older identity writer version cannot verify", async () => {
  const harness = createMeasuredContext();
  const createStore = async (release) => {
    const Store = createSeasonStore({
      identity: { ...identityPolicy, storeIdMode: undefined },
      release,
      ...LEAGUE,
    });
    const store = new Store(harness.ctx, {}, { ...harness.options, now: () => 0 });
    await Promise.all(harness.blocked.splice(0));
    return store;
  };
  const first = await createStore("first");
  await finishBackfill(first);
  const progress = structuredClone(harness.stored.get("identity:backfill"));
  harness.stored.set("poll:schedule", { release: "first", dueAt: 10000 });
  const second = await createStore("unrelated-release");
  await second.startUpdating();
  assert.deepEqual(harness.stored.get("identity:backfill"), progress);
  assert.equal((await second.identities.readStatus()).checks.verified, true);
  harness.stored.set("identity:backfill", { ...progress, version: IDENTITY_AUDIT_VERSION - 1 });
  assert.equal((await second.identities.readStatus()).checks.verified, false);
  await finishBackfill(second);
  assert.equal(harness.stored.get("identity:backfill").version, IDENTITY_AUDIT_VERSION);
  assert.equal((await second.identities.readStatus()).checks.verified, true);
});

test("a source with hundreds of vendor references is checked in bounded slices", async () => {
  const harness = createMeasuredContext();
  const store = new LeagueStore(harness.ctx, {}, harness.options);
  await store.docs.write("games/1022600001", createGame("1022600001"));
  const key = "identity:entity:league:game:1022600001";
  const entry = harness.stored.get(key);
  for (let index = 0; index < 200; index += 1)
    entry.vendors[`example-${index}`] = `missing-${index}`;
  harness.stored.set(key, entry);
  for (let step = 0; step < 100; step += 1) {
    harness.resetCalls();
    await store.identities.backfill(store.docs);
    assert.ok(harness.calls.get < IDENTITY_WORK_PER_RUN * 2 + 30);
    if ((await store.identities.readStatus()).backfill.complete) break;
  }
  assert.equal((await store.identities.readStatus()).checks.competingMappings, 200);
  assert.equal((await store.identities.readStatus()).checks.verified, false);
});

test("a late failing identity transaction still spends its reserved work before the next source", async () => {
  const harness = createMeasuredContext();
  const transaction = harness.ctx.storage.transaction;
  harness.ctx.storage.transaction = (callback) =>
    transaction((inner) =>
      callback({
        ...inner,
        get: async (key) => {
          if (key.startsWith("identity:entity:") && key.endsWith("-fail"))
            throw new Error("Ledger unavailable");
          return inner.get(key);
        },
      }),
    );
  for (let season = 2020; season < 2026; season += 1) {
    harness.stored.set(`seasons/${season}`, {
      year: season,
      games: Array.from({ length: MLB_PACE.perRun - 1 }, (_, index) =>
        createGame(`${season}-${index === MLB_PACE.perRun - 2 ? "fail" : index}`),
      ),
    });
  }
  const store = new MlbStore(harness.ctx, {}, harness.options);
  await store.identities.backfill(store.docs);
  assert.ok(harness.calls.get < MLB_PACE.perRun * 12 + 30);
  assert.equal((await store.identities.readStatus()).errors, 1);
  assert.equal((await store.identities.readStatus()).checks.verified, false);
});

test("an obsolete continuation cannot overwrite a checkpoint committed by another store instance", async () => {
  const harness = createMeasuredContext();
  harness.stored.set("seasons/2026", { year: 2026, games: [createGame("7")] });
  const store = new MlbStore(harness.ctx, {}, harness.options);
  const transaction = harness.ctx.storage.transaction;
  let begin;
  let release;
  const began = new Promise((resolve) => {
    begin = resolve;
  });
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  harness.ctx.storage.transaction = (callback) =>
    transaction((inner) =>
      callback({
        ...inner,
        get: async (key) => {
          if (key === "identity:backfill") {
            begin();
            await gate;
          }
          return inner.get(key);
        },
      }),
    );
  const pending = store.identities.backfill(store.docs);
  await began;
  const newer = {
    version: IDENTITY_AUDIT_VERSION,
    complete: false,
    checkedDocuments: 999,
    cursor: "newer",
  };
  harness.stored.set("identity:backfill", newer);
  release();
  await pending;
  assert.deepEqual(harness.stored.get("identity:backfill"), newer);
});

test("a facts publication racing a live writer cannot replace that writer's newer document", async () => {
  const harness = createMeasuredContext();
  const key = "games/1022600001";
  harness.stored.set(key, {
    boxScore: { id: "1022600001", season: 2026, state: "final", period: 4 },
  });
  const store = new LeagueStore(harness.ctx, {}, harness.options);
  let begin;
  let release;
  const began = new Promise((resolve) => {
    begin = resolve;
  });
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const replace = store.docs.replaceIfUnchanged;
  store.docs.replaceIfUnchanged = async (...args) => {
    begin();
    await gate;
    return replace(...args);
  };
  const pending = store.identities.backfill(store.docs);
  await began;
  const newer = {
    boxScore: { id: "1022600001", season: 2026, state: "final", period: 5 },
    kept: "live writer",
  };
  harness.stored.set(key, newer);
  release();
  await pending;
  assert.equal(harness.stored.get(key).boxScore.period, 5);
  assert.equal(harness.stored.get(key).kept, "live writer");
  store.docs.replaceIfUnchanged = replace;
  await finishBackfill(store);
  assert.equal(harness.stored.get(key).boxScore.period, 5);
  assert.equal((await store.identities.readStatus()).checks.verified, true);
});

test("a cancelled generation cannot publish after waiting for its checkpoint transaction", async () => {
  const harness = createMeasuredContext();
  const store = new LeagueStore(harness.ctx, {}, harness.options);
  const transaction = harness.ctx.storage.transaction;
  let begin;
  let release;
  let active = true;
  const began = new Promise((resolve) => {
    begin = resolve;
  });
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  harness.ctx.storage.transaction = (callback) =>
    transaction((inner) =>
      callback({
        ...inner,
        get: async (key) => {
          if (key === "identity:backfill") {
            begin();
            await gate;
          }
          return inner.get(key);
        },
      }),
    );
  const pending = store.identities.backfill(store.docs, () => active);
  await began;
  active = false;
  release();
  await pending;
  assert.equal(harness.stored.has("identity:backfill"), false);
});

test("hot documents and changing native facts cannot restart or starve an active coverage pass", async () => {
  const harness = createMeasuredContext();
  const store = new LeagueStore(harness.ctx, {}, harness.options);
  const key = "seasons/2026";
  await store.docs.write(key, {
    year: 2026,
    games: Array.from({ length: 90 }, (_, index) => createGame(index + 1)),
  });
  let complete = false;
  for (let step = 0; step < 200; step += 1) {
    await store.identities.backfill(store.docs);
    if ((await store.identities.readStatus()).backfill.complete) {
      complete = true;
      break;
    }
    const document = structuredClone(harness.stored.get(key));
    document.games[0].start = step % 2 ? "2026-06-01T18:00:00Z" : "2026-06-01T19:00:00Z";
    document.liveScore = step;
    await store.docs.write(key, document);
    await store.identities.lookup.save([
      {
        type: "player",
        vendor: "league",
        vendorId: "live-player",
        internalId: "live-player",
        facts: { number: String(step) },
        evidence: { method: "existing-id" },
      },
    ]);
  }
  assert.equal(complete, true);
  assert.equal((await store.identities.readStatus()).checks.verified, true);
  assert.equal((await store.identities.readStatus()).games, 90);
});

test("idle and backed-off audits preserve the allowance for newly invalidated coverage", async () => {
  const harness = createMeasuredContext();
  let now = 0;
  const store = new LeagueStore(harness.ctx, {}, { ...harness.options, now: () => now });
  await finishBackfill(store);
  for (let tick = 0; tick < IDENTITY_WORK_PER_DAY / IDENTITY_WORK_PER_RUN + 10; tick += 1) {
    now += IDENTITY_WORK_INTERVAL_MS;
    await store.identities.backfillWhenDue(store.docs);
  }
  assert.equal(harness.stored.has("identity:work"), false);
  harness.stored.set("identity:error:failed:games%2Fmissing", 1);
  harness.stored.set("games/missing", { id: "missing" });
  harness.stored.get("identity:backfill").retryAfter = now + IDENTITY_WORK_INTERVAL_MS;
  await store.identities.backfillWhenDue(store.docs);
  assert.equal(harness.stored.has("identity:work"), false);
  await store.docs.write("games/seasonless", { id: "seasonless" });
  await store.identities.backfillWhenDue(store.docs);
  assert.equal(harness.stored.get("identity:work").used, IDENTITY_WORK_PER_RUN);
});

test("candidate groups move atomically with corrected native facts", async () => {
  const harness = createMeasuredContext();
  const lookup = createIdentityLookup(harness.ctx.storage, "league");
  const facts = { season: 2026, away: "NYL", home: "LVA", start: "2026-06-01T18:00:00Z" };
  const observation = {
    type: "game",
    vendor: "league",
    vendorId: "native",
    internalId: "native",
    evidence: { method: "existing-id" },
    facts,
  };
  await lookup.save([observation]);
  const oldPrefix = nameIdentityCandidatePrefix("league", "game", facts);
  const changed = { ...facts, away: "SEA" };
  const newPrefix = nameIdentityCandidatePrefix("league", "game", changed);
  await lookup.save([{ ...observation, facts: changed }]);
  assert.equal((await harness.ctx.storage.list({ prefix: oldPrefix })).size, 0);
  assert.deepEqual(
    [...(await harness.ctx.storage.list({ prefix: newPrefix })).values()],
    ["native"],
  );
  const transaction = harness.ctx.storage.transaction;
  harness.ctx.storage.transaction = (callback) =>
    transaction((inner) =>
      callback({
        ...inner,
        put: async (key, value) => {
          if (key.startsWith("identity:candidate:")) throw new Error("Index write failed");
          return inner.put(key, value);
        },
      }),
    );
  await assert.rejects(lookup.save([observation]), /Index write failed/);
  assert.equal((await lookup.readEntry("game", "native")).facts.away, "SEA");
  assert.equal((await harness.ctx.storage.list({ prefix: oldPrefix })).size, 0);
  assert.equal((await harness.ctx.storage.list({ prefix: newPrefix })).size, 1);
});

test("an audit puts back a ledger entry missing from its candidate group, so ESPN's first naming of it adopts its ID", async () => {
  const harness = createMeasuredContext();
  const game = { ...createGame("g_00000000000a"), start: "2026-06-01T23:00:00Z" };
  const facts = { season: 2026, away: "NYL", home: "LVA", start: game.start };
  harness.stored.set(nameIdentityModeKey("wnba"), "internal");
  harness.stored.set("seasons/2026", { year: 2026, games: [game] });
  const store = new WnbaStore(harness.ctx, {}, harness.options);
  await Promise.all(harness.blocked.splice(0));
  await store.identities.lookup.save([
    {
      type: "game",
      vendor: "wnba",
      vendorId: "1022600001",
      internalId: game.id,
      facts,
      evidence: { method: "existing-id" },
    },
  ]);
  for (const key of [...harness.stored.keys()])
    if (key.startsWith(IDENTITY_CANDIDATE_PREFIX)) harness.stored.delete(key);
  await finishBackfill(store);
  const ids = await store.identities.lookup.nameStoreIds("game", [
    { vendorId: "401700001", facts },
  ]);
  assert.equal(ids.get("401700001"), game.id);
});

test("the mapping audit skips derived candidate entries rather than charging every indexed row", async () => {
  const harness = createMeasuredContext();
  const store = new LeagueStore(harness.ctx, {}, harness.options);
  await store.identities.lookup.save(
    Array.from({ length: 200 }, (_, index) => ({
      type: "game",
      vendor: "league",
      vendorId: String(index),
      internalId: String(index),
      facts: { season: 2026 },
      evidence: { method: "existing-id" },
    })),
  );
  const list = harness.ctx.storage.list;
  const visited = [];
  harness.ctx.storage.list = async (options) => {
    const entries = await list(options);
    if (options.prefix === "" && harness.stored.get("identity:backfill")?.phase === "vendors")
      for (const key of entries.keys())
        if (key.startsWith(IDENTITY_CANDIDATE_PREFIX)) visited.push(key);
    return entries;
  };
  await finishBackfill(store);
  assert.equal(visited.length, 1);
  assert.equal((await store.identities.readStatus()).checks.verified, true);
});

test("unchanged native registrations read no derived candidate keys", async () => {
  const harness = createMeasuredContext();
  const lookup = createIdentityLookup(harness.ctx.storage, "league");
  const observations = Array.from({ length: 200 }, (_, index) => ({
    type: "game",
    vendor: "league",
    vendorId: String(index),
    internalId: String(index),
    facts: { season: 2026, away: "NYL", home: "LVA", start: "2026-06-01T18:00:00Z" },
    evidence: { method: "existing-id" },
  }));
  await lookup.save(observations);
  const transaction = harness.ctx.storage.transaction;
  let indexReads = 0;
  harness.ctx.storage.transaction = (callback) =>
    transaction((inner) =>
      callback({
        ...inner,
        get: async (key) => {
          if (key.startsWith(IDENTITY_CANDIDATE_PREFIX)) indexReads += 1;
          return inner.get(key);
        },
      }),
    );
  await lookup.save(observations);
  assert.equal(indexReads, 0);
  assert.equal((await lookup.readStatus()).games, observations.length);
});

for (const cached of [false, true]) {
  test(`${cached ? "cached" : "canonical"} preparation expands known-season facts once and publication not at all in vendor mode`, async () => {
    const harness = createMeasuredContext();
    let expansions = 0;
    const identities = createIdentityDocuments(harness.ctx.storage, {
      ...identityPolicy,
      readGameFacts: (...args) => {
        expansions += 1;
        return identityPolicy.readGameFacts(...args);
      },
    });
    const document = {
      season: 2026,
      games: Array.from({ length: 30 }, (_, index) => createGame(String(index))),
    };
    const prepare = () =>
      cached
        ? identities.prepareDetailWrite("job:details:detail-answer:/season?season=2026", {
            body: document,
            at: 1,
          })
        : identities.prepareDocumentWrite("seasons/2026", document);
    const prepared = await prepare();
    assert.equal(expansions, document.games.length);
    expansions = 0;
    await identities.publishDocument(
      cached ? "job:details:detail-answer:/season?season=2026" : "seasons/2026",
      prepared.document,
      cached ? { body: document, at: 1 } : document,
    );
    assert.equal(expansions, 0);
    harness.ctx.storage.transaction = async () => {
      throw new Error("Ledger unavailable");
    };
    expansions = 0;
    const fallback = (await prepare()).document;
    assert.equal(expansions, document.games.length);
    assert.deepEqual(
      (cached ? fallback.body : fallback).games.map((game) => game.id),
      document.games.map((game) => game.id),
    );
  });
}

test("one paced recovery slice scans failed sources only once", async () => {
  const harness = createMeasuredContext();
  const store = new LeagueStore(harness.ctx, {}, { ...harness.options, now: () => 0 });
  const key = "players/2026-44";
  await store.docs.write(key, { id: "44", season: 2026, firstName: "Alex" });
  await finishBackfill(store);
  harness.stored.set(`identity:error:failed:${encodeURIComponent(key)}`, 1);
  const list = harness.ctx.storage.list;
  let failedScans = 0;
  harness.ctx.storage.list = async (options) => {
    if (options.prefix === "identity:error:failed:") failedScans += 1;
    return list(options);
  };
  await store.identities.backfillWhenDue(store.docs);
  assert.equal(failedScans, 1);
  assert.equal(harness.stored.get("identity:work").used, IDENTITY_WORK_PER_RUN);
});

test("a mapping whose check failed stays counted until a later pass checks it", async () => {
  const harness = createMeasuredContext();
  const store = new LeagueStore(harness.ctx, {}, harness.options);
  const { lookup } = store.identities;
  await lookup.save([
    {
      type: "game",
      vendor: "league",
      vendorId: "native",
      internalId: "native",
      evidence: { method: "existing-id" },
      facts: { season: 2026, away: "NYL", home: "LVA", start: "2026-06-01T18:00:00Z" },
    },
  ]);
  const failed = [...harness.stored.keys()]
    .filter((key) => isIdentityEntityKey(key) || isIdentityVendorKey(key))
    .map((key) => `identity:error:failed:${encodeURIComponent(key)}`);
  const countMappingConflicts = lookup.countMappingConflicts;
  lookup.countMappingConflicts = async () => {
    throw new Error("Ledger unavailable");
  };
  await finishBackfill(store);
  assert.deepEqual(
    failed.map((key) => harness.stored.get(key)),
    failed.map(() => 1),
  );
  let rechecked = 0;
  lookup.countMappingConflicts = async (key, vendors) => {
    rechecked += 1;
    return countMappingConflicts(key, vendors);
  };
  for (let step = 0; step < 1000 && failed.some((key) => harness.stored.has(key)); step += 1)
    await store.identities.backfill(store.docs);
  assert.ok(rechecked >= failed.length);
  assert.deepEqual(
    failed.filter((key) => harness.stored.has(key)),
    [],
  );
});

/**
 * A WNBA store over a season, which starts before its backfill and again once the refusal it met then
 * lets it retry.
 * @param {object[]} problems what the ledger has observed besides the season's own records
 * @param {boolean} [isBackfilled] whether the backfill has checked the season first
 */
async function createMovingStore(problems, isBackfilled = true) {
  const harness = createMeasuredContext();
  const ids = [0, 1].map((index) => nameStoredGameId("wnba", index));
  harness.stored.set("seasons/2026", { year: 2026, games: ids.map(createGame) });
  const backfilled = new WnbaStore(harness.ctx, {}, harness.options);
  await Promise.all(harness.blocked.splice(0));
  if (isBackfilled) await finishBackfill(backfilled);
  await backfilled.identities.lookup.save(problems);
  const retryAt = Date.parse(harness.stored.get(IDENTITY_MIGRATION_KEY).retryAt);
  new WnbaStore(harness.ctx, {}, { ...harness.options, now: () => retryAt });
  await Promise.all(harness.blocked);
  return { harness, ids };
}

const UNSETTLED = { type: "game", vendor: "espn", evidence: { method: "teams-day" } };

test("a store moves to minted IDs once the backfill verifies its ledger with nothing unsettled", async () => {
  const { harness, ids } = await createMovingStore([]);
  assert.equal(harness.stored.get(nameIdentityModeKey("wnba")), "internal");
  const games = harness.stored.get("seasons/2026").games.map((game) => game.id);
  assert.ok(games.every((id) => isMintedId("game", id)));
  assert.ok(games.every((id, index) => id !== ids[index]));
  assert.equal(harness.calls.vendor, 0);
});

for (const [reason, problems, isBackfilled] of /** @type {const} */ ([
  ["the backfill hasn't checked them", [], false],
  ["its ledger holds a record unmatched", [{ ...UNSETTLED, vendorId: "401000001" }], true],
  [
    "its ledger holds a record disputed",
    [{ ...UNSETTLED, vendorId: "401000002", disputed: true }],
    true,
  ],
])) {
  test(`a store keeps its records' IDs while ${reason}`, async () => {
    const { harness, ids } = await createMovingStore([...problems], isBackfilled);
    assert.equal(harness.stored.get(nameIdentityModeKey("wnba")), undefined);
    assert.equal(harness.stored.get(IDENTITY_MIGRATION_KEY).refusal, "coverage");
    assert.deepEqual(
      harness.stored.get("seasons/2026").games.map((game) => game.id),
      ids,
    );
  });
}

function createExistingIdentities(context, variant) {
  return variant === "WNBA"
    ? new WnbaStore(
        context.ctx,
        {},
        { fetchImpl: async () => assert.fail("Unexpected provider request") },
      ).identities
    : createIdentityDocuments(context.ctx.storage, {
        ...mlbIdentityPolicy,
        evidence: undefined,
        league: "example",
        vendor: "example",
        auditVersionOffset: undefined,
      });
}

for (const variant of ["shared", "WNBA"]) {
  test(`${variant} shared-version coverage stays current without reservations or a replay`, async () => {
    const context = createDurableObjectContext();
    context.stored.set(nameIdentityModeKey("wnba"), "internal");
    const progress = {
      version: IDENTITY_AUDIT_VERSION,
      complete: true,
      checkedDocuments: 42,
      phase: "vendors",
      coverageRevision: null,
    };
    context.stored.set("identity:backfill", progress);
    let identities = createExistingIdentities(context, variant);
    assert.equal((await identities.readStatus()).backfill.checkpoint.current, true);
    assert.equal((await identities.readStatus()).checks.verified, true);
    const before = structuredClone([...context.stored]);
    await identities.backfillWhenDue({});
    identities = createExistingIdentities(context, variant);
    await identities.backfillWhenDue({});
    assert.deepEqual([...context.stored], before);
    assert.equal((await identities.readStatus()).checks.verified, true);
  });
}

test("a negative league epoch offset cannot accept coverage older than the shared audit", async () => {
  const context = createDurableObjectContext();
  context.stored.set("identity:backfill", {
    version: IDENTITY_AUDIT_VERSION - 1,
    complete: true,
    checkedDocuments: 42,
  });
  const identities = createIdentityDocuments(context.ctx.storage, {
    ...mlbIdentityPolicy,
    evidence: undefined,
    league: "example",
    vendor: "example",
    auditVersionOffset: -1,
  });
  assert.equal((await identities.readStatus()).backfill.checkpoint.current, false);
  await identities.backfillWhenDue({});
  assert.equal(context.stored.get("identity:backfill").version, IDENTITY_AUDIT_VERSION);
});

test("optional evidence status is unknown before observation and becomes obsolete with coverage", async () => {
  const { ctx, stored } = createDurableObjectContext();
  stored.set("identity:backfill", {
    version: IDENTITY_AUDIT_VERSION,
    complete: true,
    coverageRevision: null,
  });
  const audit = createIdentityBackfill(
    ctx.storage,
    {
      lookup: {},
      isInternalMode: async () => false,
      describeSource: async () => null,
      hasFailedSources: async () => false,
      forgetSource: async () => false,
      registerObservations: async () => [],
      evidence: {
        read: async () => assert.fail("Status cannot collect evidence"),
        unavailable: describeOptionalUnavailable,
      },
    },
    () => 1000,
  );
  assert.deepEqual(
    (await audit.readStatus(0)).evidence,
    describeOptionalUnavailable("not_examined", 1000),
  );
  stored.set("identity:coverage-revision", "changed");
  assert.deepEqual(
    (await audit.readStatus(0)).evidence,
    describeOptionalUnavailable("audit_obsolete", 1000),
  );
  assert.equal(stored.get(IDENTITY_WORK_KEY), undefined);
});

for (const variant of ["shared", "WNBA"]) {
  test(`${variant} resumes an unfinished shared-version checkpoint without resetting its scan`, async () => {
    const context = createDurableObjectContext();
    context.stored.set(nameIdentityModeKey("wnba"), "internal");
    context.stored.set("identity:backfill", {
      version: IDENTITY_AUDIT_VERSION,
      complete: false,
      checkedDocuments: 42,
      phase: "facts",
      cursor: "z",
    });
    const identities = createExistingIdentities(context, variant);
    assert.equal((await identities.readStatus()).backfill.checkpoint.current, true);
    await identities.backfillWhenDue({});
    const progress = context.stored.get("identity:backfill");
    assert.equal(progress.version, IDENTITY_AUDIT_VERSION);
    assert.equal(progress.checkedDocuments, 42);
    assert.equal(progress.phase, "vendors");
  });
}

function createEvidenceAudit(callback, limits = {}) {
  const context = createDurableObjectContext();
  let at = OPTIONAL_WORK_AT;
  context.stored.set(IDENTITY_BACKFILL_KEY, {
    version: IDENTITY_AUDIT_VERSION,
    coverageRevision: null,
    complete: true,
    phase: "vendors",
    checkedDocuments: 999,
  });
  const audit = createIdentityBackfill(
    context.ctx.storage,
    {
      lookup: {},
      isInternalMode: async () => false,
      describeSource: async () => null,
      hasFailedSources: async () => false,
      forgetSource: async () => false,
      registerObservations: async () => [],
      evidence: { read: callback, unavailable: describeOptionalUnavailable, ...limits },
    },
    () => at,
  );
  return {
    ...context,
    audit,
    advance: () => {
      at += IDENTITY_WORK_INTERVAL_MS;
    },
  };
}

test("read-only evidence capability and hard read bound fail closed without leaking storage errors", async () => {
  let completed = 0;
  const h = createEvidenceAudit(async (reader) => {
    assert.deepEqual(Object.keys(reader).sort(), ["get", "list"]);
    for (let i = 0; i < EVIDENCE_READ_LIMIT + 1; i++) {
      await reader.get("private-source");
      completed++;
    }
  });
  await h.audit.backfillWhenDue({});
  const body = (await h.audit.readStatus(0)).evidence;
  assert.equal(completed, EVIDENCE_READ_LIMIT);
  assert.equal(body.reason, "evidence_read_failed");
  assert.deepEqual(body, describeOptionalUnavailable("evidence_read_failed", OPTIONAL_WORK_AT));
  assert.ok(!JSON.stringify(body).includes("private-source"));
  const before = structuredClone([...h.stored]);
  h.advance();
  await h.audit.backfillWhenDue({});
  assert.deepEqual([...h.stored], before);
});

test("interrupted evidence keeps its reservation without publishing a partial receipt", async () => {
  let active = true;
  const h = createEvidenceAudit(async () => {
    active = false;
    return { done: true, receipt: { available: true } };
  });
  const before = structuredClone(h.stored.get(IDENTITY_BACKFILL_KEY));
  await h.audit.backfillWhenDue({}, () => active);
  assert.deepEqual(h.stored.get(IDENTITY_BACKFILL_KEY), before);
  assert.equal(h.stored.get(IDENTITY_WORK_KEY).used, IDENTITY_WORK_PER_RUN);
  assert.equal((await h.audit.readStatus(0)).evidence.reason, "not_examined");
});

test("finite search stops after its source cap and never restarts a completed structural pass", async () => {
  let calls = 0;
  const h = createEvidenceAudit(async () => {
    calls++;
    return {
      cursor: "retained-source",
      done: false,
      receipt: { available: false, populationComplete: false, acceptanceEstablished: false },
    };
  });
  for (let i = 0; i < EVIDENCE_SOURCE_LIMIT + 8; i++) {
    await h.audit.backfillWhenDue({});
    h.advance();
  }
  assert.equal(calls, EVIDENCE_SOURCE_LIMIT);
  assert.equal(h.stored.get(IDENTITY_WORK_KEY).used, EVIDENCE_SOURCE_LIMIT * IDENTITY_WORK_PER_RUN);
  assert.equal(h.stored.get(IDENTITY_BACKFILL_KEY).checkedDocuments, 999);
  assert.equal(h.stored.get(IDENTITY_BACKFILL_KEY).complete, true);
});

test("a policy's own population bound stops the search and says its receipt is cut short", async () => {
  let calls = 0;
  const h = createEvidenceAudit(
    async () => {
      calls++;
      return {
        cursor: "retained-source",
        done: false,
        receipt: { available: true, reason: "verification_pending", populationComplete: true },
      };
    },
    { limit: 3 },
  );
  for (let count = 0; count < 5; count++) {
    await h.audit.backfillWhenDue({});
    h.advance();
  }
  assert.equal(calls, 3);
  const status = await h.audit.readStatus(0);
  assert.deepEqual(status.evidence, {
    available: true,
    reason: "evidence_source_limit",
    truncated: true,
    populationComplete: false,
  });
  assert.deepEqual(status.evidenceSearch, {
    attempts: 3,
    limit: 3,
    stopped: true,
    populationComplete: false,
  });
});

test("the evidence ceiling cannot block the normal required audit reservation", async () => {
  const h = createEvidenceAudit(async () => ({ done: true, receipt: { available: true } }));
  h.stored.set(IDENTITY_WORK_KEY, {
    day: Math.floor(OPTIONAL_WORK_AT / 86400000),
    used: EVIDENCE_ALLOWANCE_CEILING,
    nextAt: 0,
  });
  h.stored.get(IDENTITY_BACKFILL_KEY).complete = false;
  await h.audit.backfillWhenDue({});
  assert.equal(
    h.stored.get(IDENTITY_WORK_KEY).used,
    EVIDENCE_ALLOWANCE_CEILING + IDENTITY_WORK_PER_RUN,
  );
  assert.equal(h.stored.get(IDENTITY_BACKFILL_KEY).evidence, undefined);
});

test("a new required pass, version or revision wins the admission race", async () => {
  for (const kind of ["complete", "version", "revision"]) {
    const h = createEvidenceAudit(async () => ({ done: true, receipt: { available: true } }));
    const transaction = h.ctx.storage.transaction;
    let raced = false;
    h.ctx.storage.transaction = (callback) =>
      transaction(async (inner) => {
        if (!raced) {
          raced = true;
          if (kind === "complete") h.stored.get(IDENTITY_BACKFILL_KEY).complete = false;
          if (kind === "version") h.stored.get(IDENTITY_BACKFILL_KEY).version = 3;
          if (kind === "revision") h.stored.set(IDENTITY_COVERAGE_KEY, "private-new-revision");
        }
        return callback(inner);
      });
    await h.audit.backfillWhenDue({});
    assert.equal(h.stored.get(IDENTITY_WORK_KEY), undefined, kind);
    assert.equal(h.stored.get(IDENTITY_BACKFILL_KEY).evidence, undefined, kind);
  }
});

test("malformed admission counters are not reset or spent by optional evidence", async () => {
  for (const patch of [
    { day: "unknown" },
    { day: -1 },
    { day: Math.floor(OPTIONAL_WORK_AT / 86400000) + 1 },
    { used: -1 },
    { used: Number.NaN },
    { nextAt: -1 },
    { nextAt: Number.NaN },
  ]) {
    const h = createEvidenceAudit(async () => ({ done: true, receipt: { available: true } }));
    const budget = { day: Math.floor(OPTIONAL_WORK_AT / 86400000), used: 0, nextAt: 0, ...patch };
    h.stored.set(IDENTITY_WORK_KEY, budget);
    await h.audit.backfillWhenDue({});
    assert.deepEqual(h.stored.get(IDENTITY_WORK_KEY), budget);
    assert.equal(h.stored.get(IDENTITY_BACKFILL_KEY).evidence, undefined);
  }
  const h = createEvidenceAudit(async () => ({ done: true, receipt: { available: true } }));
  h.stored.get(IDENTITY_BACKFILL_KEY).evidenceSources = EVIDENCE_SOURCE_LIMIT;
  await h.audit.backfillWhenDue({});
  assert.equal(h.stored.get(IDENTITY_WORK_KEY), undefined);
});
