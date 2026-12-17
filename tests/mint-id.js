/**
 * The ID a lookup names one of its league's records by, minted as the ledger first sees it while
 * the store keeps minted IDs.
 * @param {ReturnType<typeof import("../shared/worker/identity.js").createIdentityLookup>} lookup
 * @param {"game" | "player"} type
 * @param {string} vendorId
 * @param {object} [facts]
 */
export async function mintId(lookup, type, vendorId, facts = undefined) {
  return (await lookup.nameStoreIds(type, [{ vendorId, facts }])).get(vendorId);
}
