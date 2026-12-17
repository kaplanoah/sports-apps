// The ids the store keeps the players and games a read of the league names under.
import { createStoreIds, nameStoreGameIds } from "../../../../shared/worker/basketball-season.js";
import { VENDOR_ID } from "../../../../shared/page/store-path.js";
import { identityPolicy } from "./identity-policy.js";

/** @typedef {{ id: string | number, name?: { firstName: string, lastName: string } }} LeaguePlayer */

/** @param {unknown} id */
const isLeagueId = (id) => VENDOR_ID.test(String(id));

/**
 * The store's ids for the players and games a read of the league names: the league's while the
 * store names its records by the league's ids, and otherwise the ledger's, minted for each record
 * it first sees. A record whose id isn't the league's is never named, so no ID is minted for it.
 * @param {Pick<import("../../../../shared/worker/identity.js").RecordIds, "nameStoreIds">} recordIds
 * @param {number} season
 * @param {{ players: LeaguePlayer[], games: string[] }} records each by the league's id, a player
 *   with her name where the read gives it
 * @returns {Promise<import("../../../../shared/worker/basketball-season.js").StoreIds>}
 */
export async function nameStoreRecords(recordIds, season, { players, games }) {
  const player = await recordIds.nameStoreIds(
    "player",
    players
      .filter(({ id }) => isLeagueId(id))
      .map(({ id, name }) => ({ vendorId: String(id), facts: { ...name, season } })),
  );
  const gameRecords = games.filter(isLeagueId).map((id) => ({ id }));
  const game = await nameStoreGameIds(recordIds, identityPolicy, gameRecords, season);
  return createStoreIds({ player, game });
}
