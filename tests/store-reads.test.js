import test from "node:test";
import assert from "node:assert/strict";
import { createSeasonParam } from "../shared/worker/seasons.js";
import {
  readAskedSeason,
  readCurrentSeason,
  readSeasonDocs,
} from "../shared/worker/store-reads.js";

/** @param {Record<string, unknown>} docs */
const createReadDoc = (docs) => async (/** @type {string} */ key) => docs[key] ?? null;

test("a season's documents come with whether it's the store's current season", async () => {
  const readDoc = createReadDoc({ "a/2026": 1, "a/2025": 2 });
  assert.deepEqual(
    await readSeasonDocs(readDoc, { season: 2026, current: 2026 }, ["a/2026", "b/2026"]),
    { docs: [1, null], isCurrentSeason: true, unavailable: null },
  );
  assert.deepEqual(await readSeasonDocs(readDoc, { season: 2025, current: 2026 }, ["a/2025"]), {
    docs: [2],
    isCurrentSeason: false,
    unavailable: null,
  });
});

test("a past season whose first document the store hasn't filled is Not available yet", async () => {
  const { unavailable } = await readSeasonDocs(createReadDoc({}), { season: 2025, current: 2026 }, [
    "a/2025",
  ]);
  assert.equal(unavailable?.status, 409);
});

test("a failed store read propagates, while an empty store has no documents", async () => {
  const failing = async () => {
    throw new Error("storage is down");
  };
  await assert.rejects(
    readSeasonDocs(failing, { season: 2026, current: 2026 }, ["a/2026"]),
    /storage is down/,
  );
  assert.deepEqual(
    await readSeasonDocs(async () => null, { season: 2026, current: null }, ["a/2026"]),
    {
      docs: [null],
      isCurrentSeason: false,
      unavailable: null,
    },
  );
});

test("the current season is the one the store keeps as current, or none before it keeps one", async () => {
  assert.equal(await readCurrentSeason(createReadDoc({ "live/current": { season: 2026 } })), 2026);
  assert.equal(await readCurrentSeason(createReadDoc({})), null);
});

test("a read's season is the one it names, or the store's current one, never the calendar's", async () => {
  const seasonParam = createSeasonParam({ firstSeason: 1997 });
  const ask = async (/** @type {string} */ query, /** @type {Record<string, unknown>} */ docs) => {
    const season = await readAskedSeason(
      seasonParam,
      new URLSearchParams(query),
      createReadDoc(docs),
    );
    return season instanceof Response ? season.status : season;
  };
  const current = { "live/current": { season: 2027 } };
  assert.deepEqual(await ask("", current), { season: 2027, current: 2027 });
  assert.deepEqual(await ask("season=2025", current), { season: 2025, current: 2027 });
  assert.equal(await ask("season=1996", current), 400);
  assert.equal(await ask("", {}), 503);
});
