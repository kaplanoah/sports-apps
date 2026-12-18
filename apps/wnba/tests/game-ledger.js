import { createIdentityDocuments } from "../../../shared/worker/identity-documents.js";
import { createDurableObjectContext } from "../../../tests/durable-object-context.js";
import { identityPolicy } from "../worker/src/identity-policy.js";

/** A new store's WNBA identity ledger, with the storage it keeps. */
export function createLedger() {
  const { ctx } = createDurableObjectContext();
  return { storage: ctx.storage, ...createIdentityDocuments(ctx.storage, identityPolicy) };
}

/**
 * Names each game in a ledger by its internal ID and by a vendor's, with the facts the WNBA's
 * policy requires of a game.
 * @param {ReturnType<typeof createLedger>["lookup"]} lookup
 * @param {{ internalId: string, vendor: string, vendorId: string | number, game: { away: string, home: string, start: string, season?: number } }[]} associations
 */
export async function saveGameAssociations(lookup, associations) {
  await lookup.save(
    associations.map(({ internalId, vendor, vendorId, game }) => ({
      type: "game",
      internalId,
      vendor,
      vendorId: String(vendorId),
      facts: {
        season: game.season ?? 2026,
        isCupFinal: false,
        away: game.away,
        home: game.home,
        start: game.start,
      },
      evidence: { method: "existing-id" },
    })),
  );
}

/**
 * A ledger's lookup that names a league game by its own ID and by ESPN's event.
 * @param {{ id: string, away: string, home: string, start: string }} game
 * @param {string | number} eventId
 */
export async function saveEspnEvent(game, eventId) {
  const { lookup } = createLedger();
  await saveGameAssociations(lookup, [
    { internalId: game.id, vendor: "wnba", vendorId: game.id, game },
    { internalId: game.id, vendor: "espn", vendorId: eventId, game },
  ]);
  return lookup;
}
