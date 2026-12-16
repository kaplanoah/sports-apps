import test from "node:test";
import assert from "node:assert/strict";
import { createDurableObjectContext } from "../../../tests/durable-object-context.js";
import { ESPN_MONTH_READ_MS } from "../../../shared/worker/espn-months.js";
import { nameSchedulePath, nameSeasonPath } from "../../../shared/page/store-path.js";
import { ESPN_VENDOR } from "../../../shared/worker/espn-adapter.js";
import { createIdentityLookup } from "../../../shared/worker/identity.js";
import { createSnapshotLoader } from "../worker/src/snapshot.js";
import { SeasonStore } from "../worker/src/store.js";
import { createFakeEspn, createMonth } from "./espn-fake.js";

const SEASON_MONTHS_2025 = [
  "202510",
  "202511",
  "202512",
  "202601",
  "202602",
  "202603",
  "202604",
  "202605",
  "202606",
];
const SEASON_MONTHS_2026 = SEASON_MONTHS_2025.map((month) => String(Number(month) + 100));

// The store's loader, as the store makes it, but on the test's clock.
/** @param {number} now */
function createNbaStore(now) {
  const { ctx } = createDurableObjectContext();
  const espn = createFakeEspn();
  const clock = { now };
  const createLoadSnapshot = (/** @type {any} */ fetchImpl) =>
    createSnapshotLoader({
      fetchImpl,
      now: () => clock.now,
      storage: ctx.storage,
      readDoc: (key) => ctx.storage.get(key),
      identityLookup: createIdentityLookup(ctx.storage, "nba", {
        readNativeVendor: async () => ESPN_VENDOR,
      }),
    }).loadSnapshot;
  const store = new SeasonStore(
    ctx,
    {},
    { now: () => clock.now, fetchImpl: espn.fetchImpl, createLoadSnapshot },
  );
  return { store, espn, clock };
}

/** @param {any} game */
const isStoreId = (game) => /^g_[0-9a-f]{12}$/.test(game.id);

test("the store saves the season ESPN lists, each game by an id of the store's own, while the next one isn't listed", async () => {
  const { store, espn } = createNbaStore(Date.parse("2026-07-15T16:00Z"));

  await store.updateSeason();

  assert.deepEqual(await store.docs.read("live/current"), { season: 2025 });
  const record = await store.docs.read(nameSeasonPath(2025));
  assert.equal(record.series.length, 15);
  assert.equal(record.standings.length, 30);
  assert.ok(record.games.length > 0 && record.games.every(isStoreId));
  const schedule = await store.docs.read(nameSchedulePath(2025));
  assert.ok(schedule.games.length > 1000 && schedule.games.every(isStoreId));
  assert.equal((await store.docs.read("live/status")).error, "");
  assert.deepEqual(espn.requests.toSorted(), [
    ...SEASON_MONTHS_2025.map((month) => `month ${month}`),
    ...SEASON_MONTHS_2026.map((month) => `month ${month}`),
    "standings 2026",
  ]);
});

test("the next season is current once ESPN lists its games, before any is played, and asks for no standings", async () => {
  const { store, espn, clock } = createNbaStore(Date.parse("2026-07-15T16:00Z"));
  await store.updateSeason();
  espn.months["202610"] = createMonth("401900001", "2026-10-20T23:30Z");
  clock.now += ESPN_MONTH_READ_MS;
  espn.requests.length = 0;

  await store.updateSeason();

  assert.deepEqual(await store.docs.read("live/current"), { season: 2026 });
  const schedule = await store.docs.read(nameSchedulePath(2026));
  assert.deepEqual(
    schedule.games.map((game) => [isStoreId(game), game.away.team, game.home.team, game.state]),
    [[true, "SAC", "MIL", "pre"]],
  );
  assert.equal((await store.docs.read("live/status")).error, "");
  assert.ok(espn.requests.every((request) => !request.startsWith("standings")));
});

test("a game keeps the store's id for it from one update to the next", async () => {
  const { store, clock } = createNbaStore(Date.parse("2026-07-15T16:00Z"));
  await store.updateSeason();
  const before = (await store.docs.read(nameSchedulePath(2025))).games.map((game) => game.id);
  clock.now += ESPN_MONTH_READ_MS;

  await store.updateSeason();

  const after = (await store.docs.read(nameSchedulePath(2025))).games.map((game) => game.id);
  assert.deepEqual(after, before);
});
