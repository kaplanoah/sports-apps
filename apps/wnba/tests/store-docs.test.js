import test from "node:test";
import assert from "node:assert/strict";
import { listSeasonGames } from "../page/js/snapshot.js";
import { listStoredGames } from "../worker/src/store-docs.js";

/** @param {Record<string, unknown>} docs */
const createReadDoc = (docs) => async (/** @type {string} */ key) => docs[key] ?? null;

const ARENA = { name: "Gainbridge Fieldhouse", city: "Indianapolis", state: "IN" };

const SCHEDULE = {
  games: [
    { id: "3", start: "2026-09-30T23:30:00Z", state: "pre", arena: ARENA },
    { id: "1", start: "2026-09-28T23:30:00Z", state: "pre" },
    { id: "2", start: "2026-09-29T23:30:00Z", state: "pre" },
  ],
};

const RECORD = {
  nearestGames: [
    { id: "2", start: "2026-09-29T23:30:00Z", state: "live" },
    { id: "3", start: "2026-09-30T23:30:00Z", state: "live" },
    { id: "4", start: "2026-10-01T23:30:00Z", state: "pre" },
  ],
  games: [{ id: "3", start: "2026-09-30T23:30:00Z", state: "final" }],
};

const READ_DOC = createReadDoc({
  "schedules/2026": SCHEDULE,
  "seasons/2026": RECORD,
  "schedules/2025": { games: [{ id: "5", state: "final" }] },
});

test("a season's stored games list each game once in order of its start, the record's copy over its teams' nearest games' over the schedule's", async () => {
  assert.deepEqual(await listStoredGames(READ_DOC, 2026), [
    { id: "1", start: "2026-09-28T23:30:00Z", state: "pre" },
    { id: "2", start: "2026-09-29T23:30:00Z", state: "live" },
    { id: "3", start: "2026-09-30T23:30:00Z", state: "final", arena: ARENA },
    { id: "4", start: "2026-10-01T23:30:00Z", state: "pre" },
  ]);
  assert.deepEqual(await listStoredGames(READ_DOC, 2024), []);
});

test("the store's detail reads find each game as the page's game sheet finds it", async () => {
  assert.deepEqual(
    await listStoredGames(READ_DOC, 2026),
    listSeasonGames(/** @type {any} */ (RECORD), /** @type {any} */ (SCHEDULE)),
  );
});
