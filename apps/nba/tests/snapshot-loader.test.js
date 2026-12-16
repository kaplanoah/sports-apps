import test from "node:test";
import assert from "node:assert/strict";
import { createDurableObjectContext } from "../../../tests/durable-object-context.js";
import { ESPN_VENDOR } from "../../../shared/worker/espn-adapter.js";
import { createIdentityLookup } from "../../../shared/worker/identity.js";
import { createSnapshotLoader } from "../worker/src/snapshot.js";
import { createFakeEspn, createMonth } from "./espn-fake.js";

// Two days into the Finals, Eastern.
const DURING_FINALS = Date.parse("2026-06-05T16:00Z");

/**
 * @param {ReturnType<typeof createFakeEspn>} espn
 * @param {number} now
 * @param {object} [options]
 * @param {any} [options.storage] the Durable Object's storage, which the store's identities share
 */
function createLoader(espn, now, { storage = createDurableObjectContext().ctx.storage } = {}) {
  return createSnapshotLoader({
    fetchImpl: espn.fetchImpl,
    now: () => now,
    storage,
    identityLookup: createIdentityLookup(storage, "nba", { nativeVendor: ESPN_VENDOR }),
  });
}

test("a season ESPN doesn't list yet reads only its months, and names no games", async () => {
  const espn = createFakeEspn({ months: {} });
  const snapshot = await createLoader(espn, DURING_FINALS).loadSnapshot(2026);
  assert.equal(snapshot.listsSeason, false);
  assert.deepEqual(snapshot.schedule, []);
  assert.deepEqual(snapshot.missing, []);
  assert.ok(espn.requests.every((request) => request.startsWith("month ")));
  assert.equal(espn.requests.length, 9);
});

test("a season under way reads yesterday's and today's scoreboards, and its standings", async () => {
  const espn = createFakeEspn();
  const snapshot = await createLoader(espn, DURING_FINALS).loadSnapshot(2025);
  assert.equal(snapshot.listsSeason, true);
  assert.deepEqual(snapshot.missing, []);
  assert.deepEqual(snapshot.failures, {});
  assert.deepEqual(espn.requests.filter((request) => !request.startsWith("month ")).toSorted(), [
    "day 20260604",
    "day 20260605",
    "standings 2026",
  ]);
});

test("a day ESPN doesn't answer for leaves the season to its months, and says why", async () => {
  const espn = createFakeEspn();
  espn.failing.add("day");
  const snapshot = await createLoader(espn, DURING_FINALS).loadSnapshot(2025);
  assert.equal(snapshot.series.length, 15);
  assert.deepEqual(snapshot.missing, []);
  assert.match(snapshot.failures.days, /503/);
});

test("ESPN's standings of the season before don't stand for a season under way", async () => {
  const espn = createFakeEspn({
    months: { 202610: createMonth("401900001", "2026-10-20T23:30Z", { score: ["101", "99"] }) },
  });
  const snapshot = await createLoader(espn, Date.parse("2026-10-21T16:00Z")).loadSnapshot(2026);
  assert.deepEqual(snapshot.standings, []);
  assert.deepEqual(snapshot.missing, ["standings"]);
  assert.match(snapshot.failures.standings, /2026 season/);
});

test("a season none of whose games has started asks for no standings, and misses none", async () => {
  const espn = createFakeEspn({
    months: { 202610: createMonth("401900001", "2026-10-20T23:30Z") },
  });
  const snapshot = await createLoader(espn, Date.parse("2026-08-15T16:00Z")).loadSnapshot(2026);
  assert.equal(snapshot.listsSeason, true);
  assert.deepEqual(snapshot.missing, []);
  assert.ok(espn.requests.every((request) => !request.startsWith("standings")));
});

test("loaders sharing the store's identities name each game alike, even loading at once", async () => {
  const { storage } = createDurableObjectContext().ctx;
  const [first, second] = await Promise.all(
    [createFakeEspn(), createFakeEspn()].map((espn) =>
      createLoader(espn, DURING_FINALS, { storage }).loadSnapshot(2025),
    ),
  );
  const ids = first.schedule.map((game) => game.id);
  assert.equal(new Set(ids).size, ids.length);
  assert.deepEqual(
    second.schedule.map((game) => game.id),
    ids,
  );
});

test("a loader without the store's identities can't name the season's games", async () => {
  const loader = createSnapshotLoader({
    fetchImpl: createFakeEspn().fetchImpl,
    now: () => DURING_FINALS,
  });
  await assert.rejects(loader.loadSnapshot(2025), /identities/);
});
