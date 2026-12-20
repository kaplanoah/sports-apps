import test from "node:test";
import assert from "node:assert/strict";
import { SeasonStore as MlbStore } from "../apps/mlb/worker/src/store.js";
import { SeasonStore as WnbaStore } from "../apps/wnba/worker/src/store.js";
import { identityPolicy } from "../apps/wnba/worker/src/identity-policy.js";
import { createDurableObjectContext } from "./durable-object-context.js";
import { createAppWorker } from "../shared/worker/app-worker.js";
import { createHealthServer } from "../shared/worker/health.js";
import { readStoreHealth } from "../shared/worker/season-store.js";
import { IDENTITY_AUDIT_VERSION } from "../shared/worker/identity-backfill.js";
import { readIdentityDiagnosis } from "../shared/worker/identity-diagnostics.js";

const nameProblem = (league, type, id, vendor = "espn") =>
  `identity:problem:identity:vendor:${encodeURIComponent(vendor)}:${league}:${type}:${encodeURIComponent(id)}`;

async function createHarness(app = "wnba") {
  const context = createDurableObjectContext();
  const { ctx } = context;
  const calls = {
    mutations: [],
    lists: [],
    reads: [],
    vendor: 0,
    store: 0,
    problemRows: 0,
    problemWindows: [],
  };
  const Store = app === "wnba" ? WnbaStore : MlbStore;
  const clock = { now: 0 };
  const store = new Store(
    ctx,
    {},
    {
      now: () => clock.now,
      fetchImpl: async () => {
        calls.vendor += 1;
        throw new Error("Unexpected vendor request");
      },
    },
  );
  await Promise.all(context.blocked);
  // The normal alarm was initialized before this health read; diagnosis must not rearm it.
  store.hasAlarm = true;
  for (const method of ["put", "delete", "setAlarm", "transaction"])
    ctx.storage[method] = async () => {
      calls.mutations.push(method);
      throw new Error("Unexpected diagnostic mutation");
    };
  const get = ctx.storage.get;
  ctx.storage.get = async (key) => {
    calls.reads.push(key);
    return get(key);
  };
  const list = ctx.storage.list;
  ctx.storage.list = async (options) => {
    calls.lists.push(options);
    const entries = await list(options);
    if (options.prefix.startsWith("identity:problem:")) {
      calls.problemRows += entries.size;
      calls.problemWindows.push({ options, keys: [...entries.keys()] });
    }
    return entries;
  };
  const env = {
    STORE: {
      idFromName: () => "store",
      get: () => ({
        fetch: async (url) => {
          calls.store += 1;
          return store.fetch(new Request(url));
        },
      }),
    },
    ACCOUNTS: { readHealth: async () => ({ ok: true, release: "abc" }) },
    EMAIL: { readHealth: async () => ({ ok: true, release: "abc" }) },
  };
  const serve = createHealthServer({ readStoreHealth, release: "abc", now: () => clock.now });
  const worker = createAppWorker({
    name: app,
    pageFiles: {},
    forwardToStore: () => Response.error(),
    readStoreHealth,
  });
  return {
    ...context,
    store,
    calls,
    clock,
    read: async () => (await serve(env)).json(),
    request: () => worker.fetch(new Request("https://example.test/health?limit=99999"), env),
  };
}

function assertReadOnly(harness, before) {
  assert.deepEqual([...harness.stored], before);
  assert.deepEqual(harness.calls.mutations, []);
  assert.equal(harness.calls.vendor, 0);
  assert.ok(
    harness.calls.reads.every(
      (key) =>
        String(key).startsWith("identity:") ||
        key === "live/feeds" ||
        /^job:[^:]+:feeds$/.test(String(key)),
    ),
  );
  assert.ok(harness.calls.lists.every(({ prefix }) => prefix.startsWith("identity:")));
}

for (const app of ["mlb", "wnba"]) {
  test(`${app}: public health diagnoses only aggregate fixed labels and leaves actual storage and vendor budgets untouched`, async () => {
    const harness = await createHarness(app);
    const { stored } = harness;
    stored.set(nameProblem(app, "game", "private-event"), "unmatched");
    stored.set(nameProblem(app, "player", "private-player"), "unmatched");
    stored.set(nameProblem(app, "game", "private-dispute", app), "disputed");
    stored.set(nameProblem(app, "private-type", "private-id", "private-vendor"), "private-value");
    stored.set("identity:problem:identity:vendor:%ZZ", "private-malformed");
    stored.set(nameProblem("foreign", "game", "private-foreign"), "unmatched");
    stored.set("push:subscription:example", { private: "private-push-content" });
    stored.set("accounts/example", { private: "private-account-content" });
    const before = structuredClone([...stored]);
    const response = await harness.request();
    assert.equal(response.status, 200);
    const health = await response.json();
    assert.equal(health.ok, true);
    assert.equal(health.services.accounts.ok, true);
    assert.equal(health.services.email.ok, true);
    const diagnosis = health.identity.diagnosis;
    assert.equal(diagnosis.available, true);
    assert.equal(diagnosis.sampled, 5);
    assert.equal(diagnosis.truncated, false);
    assert.ok(
      diagnosis.groups.some(
        (group) =>
          group.vendor === "espn" &&
          group.type === "game" &&
          group.reason === "evidence_unavailable",
      ),
    );
    assert.ok(
      diagnosis.groups.some(
        (group) => group.type === "player" && group.reason === "evidence_unavailable",
      ),
    );
    assert.ok(
      diagnosis.groups.some(
        (group) =>
          group.vendor === app &&
          group.problem === "disputed" &&
          group.reason === "disputed_association",
      ),
    );
    assert.ok(
      diagnosis.groups.some(
        (group) => group.vendor === "other" && group.type === "other" && group.problem === "other",
      ),
    );
    assert.ok(diagnosis.groups.some((group) => group.reason === "invalid_problem"));
    assert.ok(!JSON.stringify(health).includes("private-"));
    assertReadOnly(harness, before);
  });
}

test("the problem sample is capped with honest truncation and query parameters cannot raise its budget", async () => {
  const harness = await createHarness();
  for (let number = 0; number < 61; number += 1)
    harness.stored.set(nameProblem("wnba", "player", String(number)), "unmatched");
  const before = structuredClone([...harness.stored]);
  const health = await (await harness.request()).json();
  assert.equal(health.identity.diagnosis.sampled, 50);
  assert.equal(health.identity.diagnosis.truncated, true);
  assert.equal(
    health.identity.diagnosis.groups.reduce((sum, group) => sum + group.count, 0),
    50,
  );
  assert.ok(
    harness.calls.lists.some(
      ({ prefix, limit }) => prefix === "identity:problem:identity:vendor:" && limit === 51,
    ),
  );
  assert.ok(!harness.calls.lists.some(({ prefix }) => prefix.startsWith("feed:")));
  assertReadOnly(harness, before);
});

test("diagnosis takes the native vendor label from its trusted league policy", async () => {
  const { ctx, stored } = createDurableObjectContext();
  stored.set(nameProblem("wnba", "player", "private-player", "native"), "unmatched");
  const diagnosis = await readIdentityDiagnosis(ctx.storage, {
    ...identityPolicy,
    vendor: "native",
  });
  assert.deepEqual(diagnosis.groups, [
    {
      vendor: "native",
      type: "player",
      problem: "unmatched",
      reason: "evidence_unavailable",
      count: 1,
    },
  ]);
});

test("bounded vendor and entity samples preserve games beside more than fifty player and native problems", async () => {
  const harness = await createHarness();
  for (const [vendor, type] of [
    ["espn", "player"],
    ["wnba", "game"],
    ["wnba", "player"],
  ])
    for (let number = 0; number < 60; number += 1)
      harness.stored.set(nameProblem("wnba", type, String(number), vendor), "unmatched");
  for (const id of ["one", "two"]) harness.stored.set(nameProblem("wnba", "game", id), "unmatched");
  const before = structuredClone([...harness.stored]);
  const diagnosis = (await harness.read()).identity.diagnosis;
  assert.equal(diagnosis.sampled, 50);
  assert.equal(diagnosis.truncated, true);
  assert.equal(diagnosis.groups.length, 4);
  assert.ok(
    diagnosis.groups.some(
      (group) =>
        group.vendor === "espn" &&
        group.type === "game" &&
        group.reason === "evidence_unavailable" &&
        group.count === 2,
    ),
  );
  const windows = harness.calls.lists.filter(({ prefix }) =>
    prefix.startsWith("identity:problem:"),
  );
  assert.equal(windows.length, 10);
  assert.equal(windows[0].limit, 1);
  assert.ok(windows.slice(1).every(({ limit, reverse }) => limit === 51 && reverse === true));
  assert.ok(harness.calls.problemRows <= 460);
  assertReadOnly(harness, before);
});

test("fallback ranges retain malformed and unknown problems when native categories exceed the sample", async () => {
  const harness = await createHarness();
  for (let number = 0; number < 60; number += 1)
    harness.stored.set(nameProblem("wnba", "player", String(number), "wnba"), "unmatched");
  harness.stored.set("identity:problem:identity:vendor:%ZZ", "private-malformed");
  for (const vendor of ["aaa-private", "private-vendor", "zz-private"])
    harness.stored.set(nameProblem("wnba", "player", "private-player", vendor), "unmatched");
  for (const type of ["event", "game;", "other", "zz-type"])
    harness.stored.set(nameProblem("wnba", type, "private-type", "espn"), "unmatched");
  const before = structuredClone([...harness.stored]);
  const health = await harness.read();
  const diagnosis = health.identity.diagnosis;
  assert.equal(diagnosis.sampled, 50);
  assert.equal(diagnosis.truncated, true);
  assert.ok(
    diagnosis.groups.some((group) => group.reason === "invalid_problem" && group.count === 1),
  );
  assert.ok(
    diagnosis.groups.some(
      (group) => group.vendor === "other" && group.type === "player" && group.count === 3,
    ),
  );
  assert.ok(
    diagnosis.groups.some(
      (group) => group.vendor === "espn" && group.type === "other" && group.count === 4,
    ),
  );
  assert.ok(!JSON.stringify(health).includes("private-"));
  assert.ok(harness.calls.problemRows <= 460);
  const categoryPrefixes = harness.calls.problemWindows
    .filter(({ options }) => options.prefix !== "identity:problem:identity:vendor:")
    .map(({ options }) => options.prefix);
  for (const { options, keys } of harness.calls.problemWindows)
    if (options.start !== undefined)
      assert.ok(keys.every((key) => !categoryPrefixes.some((prefix) => key.startsWith(prefix))));
  assertReadOnly(harness, before);
});

test("storage range fixtures use inclusive starts and exclusive ends in either order", async () => {
  const { ctx, stored } = createDurableObjectContext();
  for (const key of ["a", "b", "c", "d"]) stored.set(key, key);
  assert.deepEqual(
    [...(await ctx.storage.list({ start: "b", end: "d" }))].map(([key]) => key),
    ["b", "c"],
  );
  assert.deepEqual(
    [...(await ctx.storage.list({ start: "b", end: "d", reverse: true }))].map(([key]) => key),
    ["c", "b"],
  );
});

test("unrecognized game-problem states stay unknown in public", async () => {
  const harness = await createHarness();
  harness.stored.set(nameProblem("wnba", "game", "private-event"), "private-state");
  const before = structuredClone([...harness.stored]);
  const health = await harness.read();
  assert.deepEqual(health.identity.diagnosis.groups, [
    { vendor: "espn", type: "game", problem: "other", reason: "evidence_unavailable", count: 1 },
  ]);
  assert.ok(!JSON.stringify(health).includes("private-"));
  assertReadOnly(harness, before);
});

test("an empty problem window skips all category reads", async () => {
  const harness = await createHarness();
  const before = structuredClone([...harness.stored]);
  assert.deepEqual((await harness.read()).identity.diagnosis, {
    available: true,
    sampled: 0,
    truncated: false,
    groups: [],
  });
  assert.equal(
    harness.calls.lists.filter(({ prefix }) => prefix.startsWith("identity:problem:")).length,
    1,
  );
  assertReadOnly(harness, before);
});

test("diagnostic storage failures expose no error payload and leave sports health and coverage unchanged", async () => {
  const harness = await createHarness();
  harness.stored.set("identity:backfill", { version: IDENTITY_AUDIT_VERSION, complete: true });
  const list = harness.ctx.storage.list;
  harness.ctx.storage.list = async (options) => {
    if (options.prefix === "identity:problem:identity:vendor:")
      throw new Error("private-storage-message");
    return list(options);
  };
  const before = structuredClone([...harness.stored]);
  const health = await harness.read();
  assert.equal(health.ok, true);
  assert.equal(health.identity.checks.verified, true);
  assert.equal(health.identity.errors, 0);
  assert.deepEqual(health.identity.diagnosis, { available: false });
  assert.ok(!JSON.stringify(health).includes("private-storage-message"));
  assertReadOnly(harness, before);
});
