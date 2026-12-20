// The ids the store keeps the players and games a read of the source names under.
import { createStoreIds, nameStoreGameIds } from "../../../../shared/worker/basketball-season.js";
import { VENDOR_ID } from "../../../../shared/page/store-path.js";
import { identityPolicy } from "./identity-policy.js";

/**
 * A player by the source's id, with her name, and any other facts that tell her apart, where the
 * read gives them.
 * @typedef {{ id: string | number, name?: { firstName: string, lastName: string }, facts?: Record<string, unknown> }} SourcePlayer
 */

/** @param {unknown} id */
const isSourceId = (id) => VENDOR_ID.test(String(id));

/**
 * Each player once, with every fact her reads give. A batch that named one player twice would
 * leave the ledger two candidates for her, and match neither.
 * @param {SourcePlayer[]} players
 */
function mergePlayers(players) {
  /** @type {Map<string, Record<string, unknown>>} */
  const byId = new Map();
  for (const { id, name, facts } of players.filter((player) => isSourceId(player.id))) {
    byId.set(String(id), { ...byId.get(String(id)), ...name, ...facts });
  }
  return [...byId].map(([vendorId, facts]) => ({ vendorId, facts }));
}

/**
 * The store's ids for the players and games a read of the source names: the source's while the
 * store names its records by the source's ids, and otherwise the ledger's, minted for each record
 * it first sees. A record whose id isn't the source's is never named, so no ID is minted for it.
 * @param {Pick<import("../../../../shared/worker/identity.js").RecordIds, "nameStoreIds">} recordIds
 * @param {number} season
 * @param {{ players: SourcePlayer[], games: string[] }} records each by the source's id
 * @returns {Promise<import("../../../../shared/worker/basketball-season.js").StoreIds>}
 */
export async function nameStoreRecords(recordIds, season, { players, games }) {
  const player = await recordIds.nameStoreIds(
    "player",
    mergePlayers(players).map(({ vendorId, facts }) => ({
      vendorId,
      facts: { ...facts, season },
    })),
  );
  const gameRecords = games.filter(isSourceId).map((id) => ({ id }));
  const game = await nameStoreGameIds(recordIds, identityPolicy, gameRecords, season);
  return createStoreIds({ player, game });
}
