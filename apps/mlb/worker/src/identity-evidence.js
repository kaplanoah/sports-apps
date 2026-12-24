import { readEasternDay } from "#shared/days.js";
import { createIdentityLookup } from "../../../../shared/worker/identity.js";
import { nameFeedKey, nameStoredFeedKey } from "../../../../shared/worker/feed-keeper.js";
import { listMlbRequests } from "./adapters/feed-requests.js";
import { nameRotationKey } from "./adapters/rotations.js";
import { readScheduleRevision } from "./season-updater.js";
import { classifyCandidate } from "./identity-evidence-classification.js";
import {
  readCatalog,
  readCatalogGameEvidence,
  describeRoles,
} from "./adapters/identity-evidence.js";

const MAX_ROTATION_ROWS = 1000;

/** @param {string} reason @param {number} at */
const describeUnavailable = (reason, at) => ({
  available: false,
  reason,
  observedAt: at,
  selected: 1,
  examined: 0,
  unexamined: 1,
  unresolved: 1,
  populationComplete: false,
  acceptanceEstablished: false,
});

/**
 * The audit supplies its current ledger entry and a read-only reader in the same transaction.
 * The calendar scope is independent of the retained facts being examined.
 * @param {{get: (key: string) => Promise<any>}} reader
 * @param {any} entry
 * @param {number} at
 */
export async function readGameEvidence(reader, entry, at) {
  const id = entry?.vendors?.mlb;
  if (
    entry?.league !== "mlb" ||
    entry.type !== "game" ||
    typeof id !== "string" ||
    !/^[1-9]\d*$/.test(id) ||
    !Number.isSafeInteger(Number(id))
  )
    return describeUnavailable("typed_association_unavailable", at);
  const season = readEasternDay(at).year;
  const requestPath = listMlbRequests(season, at).seasonGames;
  const key = nameStoredFeedKey(await nameFeedKey("seasonGames", requestPath));
  const catalog = readCatalog(await reader.get(key), at);
  if (!catalog) return describeUnavailable("retained_catalog_unavailable", at);
  if (!catalog.games.every((game) => game && readCatalogGameEvidence(game, requestPath, season)))
    return describeUnavailable("retained_catalog_incomplete", at);
  const revision = await readScheduleRevision({ read: (name) => reader.get(name) }, season);
  if (revision === null) return describeUnavailable("schedule_marker_unavailable", at);
  const mapped = await createIdentityLookup(reader, "mlb").read("game", "mlb", id);
  if (mapped !== entry.id) return describeUnavailable("association_mismatch", at);
  const roles = describeRoles(catalog.games, id);
  if (roles.clubs.length > 2) return describeUnavailable("rotation_scope_exceeds_limit", at);
  let missing = 0;
  let matches = 0;
  let documents = 0;
  for (const year of [season - 1, season]) {
    for (const club of roles.clubs) {
      const rotation = await reader.get(nameRotationKey(year, club));
      documents += 1;
      if (rotation === undefined || rotation === null) {
        missing += 1;
        continue;
      }
      if (
        rotation.club !== club ||
        !Array.isArray(rotation.games) ||
        rotation.games.length > MAX_ROTATION_ROWS
      )
        return describeUnavailable("rotation_evidence_unavailable", at);
      matches += rotation.games.filter(
        (row) => Number.isSafeInteger(row?.id) && String(row.id) === id,
      ).length;
    }
  }
  const result = classifyCandidate(
    { vendorId: id, facts: entry.facts },
    [{ provider: "mlb-stats", selection: "configured-season", requestPath, games: catalog.games }],
    [season],
  );
  return {
    available: true,
    observedAt: at,
    selected: 1,
    examined: 1,
    unexamined: 0,
    unresolved: Number(result.classification === "unresolved"),
    classification: result.classification,
    reason: result.reason ?? null,
    inconsistentFields: result.inconsistentFields ?? [],
    missingRetainedFields: result.missingRetainedFields ?? [],
    scope: "one_typed_game_association",
    selection: "first_typed_game_in_audit",
    consistency: "same_transaction",
    source: {
      sport: 1,
      season,
      capturedAt: catalog.at,
      game: roles.game,
      starter: roles.starter,
      freshness: "retained_not_refetched",
      completeness: "not_established",
    },
    rotations: {
      seasons: 2,
      documents,
      missing,
      matchingRows: matches,
      coverage: "retained_documents_only",
    },
    populationUnexamined: null,
    populationComplete: false,
    acceptanceEstablished: false,
  };
}
