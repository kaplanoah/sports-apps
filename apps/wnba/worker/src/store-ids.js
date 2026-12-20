// The ids the store keeps the players a read of the source names under.
import { readStoreId } from "../../../../shared/worker/basketball-season.js";
import { VENDOR_ID } from "../../../../shared/page/store-path.js";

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
 * The store's id for each player a read of the source names, by the source's id: the source's while
 * the store names its records by the source's ids, and otherwise the ledger's, minted for each
 * player it first sees. A player whose id isn't the source's is never named, so no ID is minted for
 * her, and asking for her id fails.
 * @param {Pick<import("../../../../shared/worker/identity.js").RecordIds, "nameStoreIds">} recordIds
 * @param {number} season
 * @param {SourcePlayer[]} players
 * @returns {Promise<(sourceId: string | number) => string>}
 */
export async function namePlayerIds(recordIds, season, players) {
  const named = await recordIds.nameStoreIds(
    "player",
    mergePlayers(players).map(({ vendorId, facts }) => ({
      vendorId,
      facts: { ...facts, season },
    })),
  );
  return (id) => readStoreId(named, "player", id);
}
