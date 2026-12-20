import test from "node:test";
import assert from "node:assert/strict";
import { nameStoreRecords } from "../worker/src/store-ids.js";

test("a read names only the players and games the source's ids name, minting nothing for the rest", async () => {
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

test("a player a read names twice is named once, with every fact each read gives", async () => {
  /** @type {{ vendorId: string, facts: Record<string, unknown> }[]} */
  const named = [];
  const recordIds = {
    /** @param {"game" | "player"} type @param {{ vendorId: string, facts: Record<string, unknown> }[]} records */
    nameStoreIds: async (type, records) => {
      if (type === "player") named.push(...records);
      return new Map(records.map(({ vendorId }) => [vendorId, vendorId]));
    },
  };
  await nameStoreRecords(recordIds, 2026, {
    players: [
      { id: "2998928", name: { firstName: "Breanna", lastName: "Stewart" } },
      { id: "4066533", name: { firstName: "Sabrina", lastName: "Ionescu" } },
      { id: 2998928, facts: { team: "NYL", birthdate: "1994-08-27" } },
    ],
    games: [],
  });

  assert.deepEqual(named, [
    {
      vendorId: "2998928",
      facts: {
        firstName: "Breanna",
        lastName: "Stewart",
        team: "NYL",
        birthdate: "1994-08-27",
        season: 2026,
      },
    },
    {
      vendorId: "4066533",
      facts: { firstName: "Sabrina", lastName: "Ionescu", season: 2026 },
    },
  ]);
});
