import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describeClubStarts, listClubStarterIds } from "../worker/src/adapters/rotations.js";
import { SeasonStore } from "../worker/src/store.js";
import { createDurableObjectContext } from "../../../tests/durable-object-context.js";

// Reduced from the public schedule response in 2026-10-09-season.json.
const schedule = JSON.parse(
  readFileSync(new URL("./fixtures/rotation-identity-schedule.json", import.meta.url), "utf8"),
);
const KEY = "rotations/2026-PHI";
const OPTIONS = { fetchImpl: async () => assert.fail("Unexpected provider request") };

function createRotation(count = 1) {
  const answer = structuredClone(schedule);
  if (count > 1) {
    const game = answer.dates[0].games[0];
    answer.dates[0].games = Array.from({ length: count }, (_, index) => {
      const copy = structuredClone(game);
      const side = Object.values(copy.teams).find((team) => team.team.id === 143);
      side.probablePitcher.id = 10000 + index;
      return copy;
    });
  }
  const ids = listClubStarterIds(answer, "PHI");
  return describeClubStarts({
    club: "PHI",
    from: "2026-01-01",
    through: "2026-12-31",
    schedule: answer,
    pitchers: new Map(ids.map((id) => [id, { id, name: "Example", hand: "R", starts: [] }])),
  });
}

async function finishAudit(context) {
  for (let step = 0; step < 500; step += 1) {
    const store = new SeasonStore(context.ctx, {}, OPTIONS);
    if ((await store.identities.readStatus()).backfill.complete) return store;
    await store.identities.backfill(store.docs);
  }
  assert.fail("Audit did not finish within bounded slices");
}

test("rotation ingestion registers adapter starter IDs only as players without changing its shape", async () => {
  const context = createDurableObjectContext();
  const store = new SeasonStore(context.ctx, {}, OPTIONS);
  const rotation = createRotation();
  const id = String(rotation.games[0].id);
  for (let repeat = 0; repeat < 2; repeat += 1) await store.docs.write(KEY, rotation);
  assert.deepEqual(await store.docs.read(KEY), rotation);
  assert.equal(await store.identities.lookup.read("player", "mlb", id), id);
  assert.equal(await store.identities.lookup.read("game", "mlb", id), null);
  assert.equal((await store.identities.readStatus()).games, 0);
});

test("rotation ingestion preserves a legitimate same-number game and genuine game observations", async () => {
  const context = createDurableObjectContext();
  const store = new SeasonStore(context.ctx, {}, OPTIONS);
  const rotation = createRotation();
  const id = String(rotation.games[0].id);
  await store.docs.write("seasons/2026", {
    year: 2026,
    games: [{ id, away: "ATL", home: "PHI", start: "2026-06-01T18:00:00Z" }],
  });
  const before = await store.identities.lookup.readEntry("game", id);
  assert.ok(before);
  await store.docs.write(KEY, rotation);
  assert.deepEqual(await store.identities.lookup.readEntry("game", id), before);
  assert.equal(await store.identities.lookup.read("game", "mlb", id), id);
  assert.equal(await store.identities.lookup.read("player", "mlb", id), id);
});

test("rotation audit resumes nested slices and interruption without inventing games or changing saved links", async () => {
  const context = createDurableObjectContext();
  const rotation = createRotation(30);
  context.stored.set(KEY, rotation);
  const reminders = { games: [{ id: "123", season: 2026 }], verifiedAt: 1234 };
  context.stored.set("push:reminder-games", structuredClone(reminders));
  let store = new SeasonStore(context.ctx, {}, OPTIONS);
  await store.identities.backfill(store.docs);
  const checkpoint = structuredClone(context.stored.get("identity:backfill"));
  assert.ok(checkpoint.pending.offset > 0);
  assert.equal((await store.identities.readStatus()).checks.verified, false);
  let active = true;
  const get = context.ctx.storage.get;
  context.ctx.storage.get = async (key) => {
    const result = await get(key);
    if (key === KEY) active = false;
    return result;
  };
  await store.identities.backfill(store.docs, () => active);
  assert.deepEqual(context.stored.get("identity:backfill"), checkpoint);
  context.ctx.storage.get = get;
  store = await finishAudit(context);
  const status = await store.identities.readStatus();
  assert.equal(status.backfill.complete, true);
  assert.equal(status.checks.verified, true);
  assert.equal(status.games, 0);
  assert.equal(status.players, 30);
  assert.deepEqual(await store.docs.read(KEY), rotation);
  assert.deepEqual(context.stored.get("push:reminder-games"), reminders);
  const completed = structuredClone([...context.stored]);
  await store.identities.backfill(store.docs);
  assert.deepEqual([...context.stored], completed);
});

test("rotation re-audit invalidates old coverage while preserving a preexisting rotation-only game association", async () => {
  const context = createDurableObjectContext();
  const original = createRotation();
  const rotation = { ...original, games: original.games.map((row) => ({ ...row, season: 2026 })) };
  let store = new SeasonStore(context.ctx, {}, OPTIONS);
  const id = String(rotation.games[0].id);
  await store.identities.lookup.save([
    {
      type: "game",
      vendor: "mlb",
      vendorId: id,
      internalId: id,
      facts: { season: 2026, date: rotation.games[0].date },
      evidence: { method: "existing-id" },
    },
  ]);
  const association = await store.identities.lookup.readEntry("game", id);
  context.stored.set(KEY, rotation);
  context.stored.set("identity:backfill", {
    version: 3,
    complete: true,
    checkedDocuments: 999,
    phase: "vendors",
  });
  assert.equal((await store.identities.readStatus()).backfill.complete, false);
  assert.equal((await store.identities.readStatus()).checks.verified, false);
  await store.identities.backfill(store.docs);
  assert.equal(await store.identities.lookup.read("player", "mlb", id), id);
  assert.ok(context.stored.get("identity:backfill").checkedDocuments < 999);
  store = await finishAudit(context);
  assert.deepEqual(await store.identities.lookup.readEntry("game", id), association);
  assert.equal(await store.identities.lookup.read("game", "mlb", id), id);
  assert.equal(await store.identities.lookup.read("player", "mlb", id), id);
  assert.deepEqual(await store.docs.read(KEY), rotation);
  assert.equal((await store.identities.readStatus()).checks.verified, true);
});

test("rotation-specific classification leaves other game-bearing fields as games", async () => {
  const context = createDurableObjectContext();
  const store = new SeasonStore(context.ctx, {}, OPTIONS);
  await store.docs.write(KEY, {
    ...createRotation(),
    lastGame: { id: "example-game", season: 2026 },
  });
  assert.equal(await store.identities.lookup.read("game", "mlb", "example-game"), "example-game");
  assert.equal(await store.identities.lookup.read("player", "mlb", "example-game"), null);
});
