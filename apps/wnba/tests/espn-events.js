import { createIdentityDocuments } from "../../../shared/worker/identity-documents.js";
import { createDurableObjectContext } from "../../../tests/durable-object-context.js";
import { identityPolicy } from "../worker/src/identity-policy.js";

/**
 * A store's identity ledger that names a league game by its own ID and by ESPN's event.
 * @param {{ id: string, away: string, home: string, start: string }} game
 * @param {string | number} eventId
 */
export async function saveEspnEvent({ id, away, home, start }, eventId) {
  const { ctx } = createDurableObjectContext();
  const { lookup } = createIdentityDocuments(ctx.storage, identityPolicy);
  const facts = { season: 2026, isCupFinal: false, away, home, start };
  const evidence = { method: "existing-id" };
  await lookup.save([
    { type: "game", internalId: id, vendor: "wnba", vendorId: id, facts, evidence },
    { type: "game", internalId: id, vendor: "espn", vendorId: String(eventId), facts, evidence },
  ]);
  return lookup;
}
