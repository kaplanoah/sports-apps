import test from "node:test";
import assert from "node:assert/strict";
import { readGameFacts, readStoreId } from "../shared/worker/basketball-season.js";

test("a record takes the id the store keeps it under, and one the store has no id for stops the read", () => {
  const ids = new Map([["1", "g_000000000001"]]);
  assert.equal(readStoreId(ids, "game", 1), "g_000000000001");
  assert.throws(() => readStoreId(ids, "game", "3"), /no id for a game/);
});

test("a game's facts keep each fact it holds and the season it's read for unless it names its own", () => {
  assert.deepEqual(readGameFacts({ id: "1", isCupFinal: false, round: 2 }, 2026), {
    season: 2026,
    isCupFinal: false,
    round: 2,
  });
  assert.deepEqual(readGameFacts({ id: "1", season: 2025, round: null }, 2026), {
    season: 2025,
  });
  assert.deepEqual(readGameFacts({ id: "1", start: "2026-06-01T23:00:00Z" }, null), {});
});
