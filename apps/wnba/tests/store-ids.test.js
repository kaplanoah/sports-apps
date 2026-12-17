import test from "node:test";
import assert from "node:assert/strict";
import { nameStoreRecords } from "../worker/src/store-ids.js";

test("a read names only the players and games the league's ids name, minting nothing for the rest", async () => {
  /** @type {Record<string, string[]>} */
  const named = { player: [], game: [] };
  const recordIds = {
    /** @param {"game" | "player"} type @param {{ vendorId: string }[]} records */
    nameStoreIds: async (type, records) => {
      named[type].push(...records.map(({ vendorId }) => vendorId));
      return new Map(records.map(({ vendorId }) => [vendorId, vendorId]));
    },
  };
  const ids = await nameStoreRecords(recordIds, 2026, {
    players: [{ id: 1627668 }, { id: "p_0123456789ab" }, { id: "Stewart" }, { id: "" }],
    games: ["1022600101", "g_0123456789ab", ""],
  });

  assert.deepEqual(named, { player: ["1627668"], game: ["1022600101"] });
  assert.equal(ids.player(1627668), "1627668");
  assert.throws(() => ids.player("p_0123456789ab"), /no id for a player/);
});
