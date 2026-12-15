import test from "node:test";
import assert from "node:assert/strict";
import { listStoredGames } from "../worker/src/store-docs.js";

/** @param {Record<string, unknown>} docs */
const createReadDoc = (docs) => async (/** @type {string} */ key) => docs[key] ?? null;

test("a season's stored games list each game once, the record's copy over its teams' nearest games' over the schedule's", async () => {
  const readDoc = createReadDoc({
    "schedules/2026": {
      games: [
        { id: "1", state: "pre" },
        { id: "2", state: "pre" },
        { id: "3", state: "pre" },
      ],
    },
    "seasons/2026": {
      nearestGames: [
        { id: "2", state: "live" },
        { id: "3", state: "live" },
        { id: "4", state: "pre" },
      ],
      games: [{ id: "3", state: "final" }],
    },
    "schedules/2025": { games: [{ id: "5", state: "final" }] },
  });

  assert.deepEqual(await listStoredGames(readDoc, 2026), [
    { id: "1", state: "pre" },
    { id: "2", state: "live" },
    { id: "3", state: "final" },
    { id: "4", state: "pre" },
  ]);
  assert.deepEqual(await listStoredGames(readDoc, 2024), []);
});
