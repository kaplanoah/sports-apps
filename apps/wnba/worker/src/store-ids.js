// The ids the store keeps the players a read of the source names under.
import { VENDOR_ID } from "../../../../shared/page/store-path.js";

/**
 * A player by the source's id, with her name, and any other facts that tell her apart, where the
 * read gives them.
 * @typedef {{ id: string | number, name?: { firstName: string, lastName: string }, facts?: Record<string, unknown> }} SourcePlayer
 */

/** @param {unknown} id */
const isSourceId = (id) => VENDOR_ID.test(String(id));

/**
 * The store's id for each player a read of the source names, by the source's id: the source's while
 * the store names its records by the source's ids, and otherwise the ledger's, minted for each
 * player it first sees. A player whose id isn't the source's is never named, so no ID is minted for
 * her, and the map has none for her.
 * @param {Pick<import("../../../../shared/worker/identity.js").RecordIds, "nameStoreIds">} recordIds
 * @param {number | undefined} season
 * @param {SourcePlayer[]} players
 * @returns {Promise<Map<string, string>>} each player's store id, by the source's
 */
export const namePlayerIds = (recordIds, season, players) =>
  recordIds.nameStoreIds(
    "player",
    players
      .filter((player) => isSourceId(player.id))
      .map(({ id, name, facts }) => ({
        vendorId: String(id),
        facts: { ...name, ...facts, season },
      })),
  );
