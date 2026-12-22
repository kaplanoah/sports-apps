import test from "node:test";
import assert from "node:assert/strict";
import { namePlayerIds } from "../worker/src/store-ids.js";

test("a read names only the players the source's ids name, minting nothing for the rest", async () => {
  /** @type {string[]} */
  const named = [];
  const recordIds = {
    /** @param {"game" | "player"} type @param {{ vendorId: string }[]} records */
    nameStoreIds: async (type, records) => {
      if (type === "player") named.push(...records.map(({ vendorId }) => vendorId));
      return new Map(records.map(({ vendorId }) => [vendorId, `p_${vendorId}`]));
    },
  };
  const ids = await namePlayerIds(recordIds, 2026, [
    { id: 1627668 },
    { id: "p_0123456789ab" },
    { id: "Stewart" },
    { id: "" },
  ]);

  assert.deepEqual(named, ["1627668"]);
  assert.deepEqual([...ids], [["1627668", "p_1627668"]]);
});
