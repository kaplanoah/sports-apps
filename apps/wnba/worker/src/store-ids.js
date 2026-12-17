// The ids the store keeps the players and games a read of the league names under.
import { createStoreIds, nameStoreGameIds } from "../../../../shared/worker/basketball-season.js";
import { identityPolicy } from "./identity-policy.js";

/** @typedef {{ id: string | number, name?: { firstName: string, lastName: string } }} LeaguePlayer */

/**
 * The store's ids for the players and games a read of the league names: the league's while the
 * store names its records by the league's ids, and otherwise the ledger's, minted for each record
 * it first sees.
 * @param {Pick<import("../../../../shared/worker/identity.js").RecordIds, "nameStoreIds">} recordIds
 * @param {number} season
 * @param {{ players: LeaguePlayer[], games: string[] }} records each by the league's id, a player
 *   with her name where the read gives it
 * @returns {Promise<import("../../../../shared/worker/basketball-season.js").StoreIds>}
 */
export async function nameStoreRecords(recordIds, season, { players, games }) {
  const player = await recordIds.nameStoreIds(
    "player",
    players.map(({ id, name }) => ({ vendorId: String(id), facts: { ...name, season } })),
  );
  const gameRecords = games.map((id) => ({ id }));
  const game = await nameStoreGameIds(recordIds, identityPolicy, gameRecords, season);
  return createStoreIds({ player, game });
}
