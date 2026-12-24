import { readCurrentSeason } from "../../../../shared/worker/store-reads.js";
import { createIdentityLookup } from "../../../../shared/worker/identity.js";
import { hashTextInFull } from "../../../../shared/worker/hash-text.js";
import { nameFeedKey, nameStoredFeedKey } from "../../../../shared/worker/feed-keeper.js";
import { listMlbRequests } from "./adapters/feed-requests.js";
import { ROTATION_KEY_PREFIX } from "./adapters/rotations.js";
import { readScheduleRevision } from "./season-updater.js";
import { classifyCandidate } from "./identity-evidence-classification.js";
import {
  readCatalog,
  describeRoles,
  readRotationScope,
  selectRotationCandidates,
} from "./adapters/identity-evidence.js";

/** @param {string} reason @param {number} at @param {any} [scope] */
export const describeUnavailableEvidence = (reason, at, scope = {}) => ({
  available: false,
  reason,
  observedAt: at,
  selected: 0,
  examined: 0,
  unexamined: null,
  unresolved: null,
  populationComplete: false,
  acceptanceEstablished: false,
  ...scope,
});

/**
 * A bounded search result describes only the current rotation document, never a historical census.
 * @param {{get: (key: string) => Promise<any>, list: (options: any) => Promise<Map<string, any>>}} reader
 * @param {any} after
 * @param {number} at
 */
export async function readEvidenceCohort(reader, after, at) {
  const pending = after && typeof after === "object" ? after : null;
  if (
    pending
      ? typeof pending.key !== "string" ||
        !pending.key.startsWith(ROTATION_KEY_PREFIX) ||
        !Number.isSafeInteger(pending.offset) ||
        pending.offset < 1 ||
        !/^[0-9a-f]{64}$/.test(pending.token)
      : typeof after !== "string"
  )
    return {
      done: true,
      receipt: describeUnavailableEvidence("evidence_checkpoint_unavailable", at),
    };
  const sources = pending
    ? new Map([[pending.key, await reader.get(pending.key)]])
    : await reader.list({
        prefix: ROTATION_KEY_PREFIX,
        ...(after && { startAfter: after }),
        limit: 1,
      });
  if (!sources.size)
    return {
      done: true,
      receipt: describeUnavailableEvidence("no_more_retained_rotation_documents", at),
    };
  const [key, rotation] = [...sources][0];
  const rotationScope = readRotationScope(key, rotation);
  const result = (receipt, cursor = key) => ({ cursor, done: false, receipt });
  if (!rotationScope)
    return {
      ...result(describeUnavailableEvidence("rotation_evidence_unavailable", at)),
      done: !!pending,
    };
  const current = await readCurrentSeason((name) => reader.get(name));
  if (!Number.isInteger(current))
    return { ...result(describeUnavailableEvidence("current_season_unavailable", at)), done: true };
  const requestedYears = [
    ...new Set([rotationScope.season, Math.min(rotationScope.season + 1, current), current]),
  ].sort();
  const catalogs = [];
  const revisions = [];
  const capturedAt = [];
  const unavailableYears = [];
  const failedYears = [];
  const availableYears = [];
  for (const season of requestedYears) {
    const requestPath = listMlbRequests(season, at).seasonGames;
    const catalogKey = nameStoredFeedKey(await nameFeedKey("seasonGames", requestPath));
    const record = await reader.get(catalogKey);
    if (record?.failedAt !== undefined) failedYears.push(season);
    const catalog = readCatalog(record, at, requestPath, season);
    const revision = catalog
      ? await readScheduleRevision({ read: (name) => reader.get(name) }, season)
      : null;
    if (!catalog || revision === null) {
      unavailableYears.push(season);
      continue;
    }
    catalogs.push({
      provider: "mlb-stats",
      selection: "configured-season",
      requestPath,
      games: catalog.games,
    });
    capturedAt.push(catalog.at);
    revisions.push(revision);
    availableYears.push(season);
  }
  const scope = {
    scope: "one_retained_rotation_document",
    rotationSeason: rotationScope.season,
    rotationRows: rotationScope.rows,
    unexamined: rotationScope.ids.length,
    source: {
      sport: 1,
      requestedYears,
      availableYears,
      unavailableYears,
      failedYears,
      capturedAt,
      completeness: "not_established",
      freshness: "retained_not_refetched",
    },
  };
  if (!catalogs.length)
    return {
      ...result(describeUnavailableEvidence("retained_catalog_unavailable", at, scope)),
      done: true,
    };
  // Continuation binds the actual retained inputs, not a marker that can outlive a partial refresh.
  // Each receipt still describes this transaction only; earlier absent lookups are not combined.
  const token = await hashTextInFull(
    JSON.stringify({ rotation, catalogs, revisions, source: scope.source }),
  );
  if (pending && pending.token !== token)
    return {
      done: true,
      receipt: describeUnavailableEvidence("evidence_inputs_changed", at, scope),
    };
  const ordered = selectRotationCandidates(rotationScope.ids, catalogs);
  const offset = pending?.offset ?? 0;
  if (pending && offset >= ordered.length)
    return {
      done: true,
      receipt: describeUnavailableEvidence("evidence_checkpoint_unavailable", at, scope),
    };
  const id = ordered[offset];
  const nextCursor = offset + 1 < ordered.length ? { key, offset: offset + 1, token } : key;
  const roles = catalogs.map((catalog) => describeRoles(catalog.games, id));
  const providerGameObserved = roles.some((role) => role.game);
  if (!providerGameObserved)
    return result(describeUnavailableEvidence("independent_identity_unavailable", at, scope));
  const counts = { selected: 1, unexamined: rotationScope.ids.length - 1 };
  const snapshot = {
    available: true,
    observedAt: at,
    ...scope,
    ...counts,
    populationUnexamined: null,
    populationComplete: false,
    acceptanceEstablished: false,
  };
  const lookup = createIdentityLookup(reader, "mlb");
  const internalId = await lookup.read("game", "mlb", id);
  if (!internalId)
    return result(
      {
        ...snapshot,
        examined: 0,
        absentAssociations: 1,
        unresolved: 0,
        reason: "no_typed_game_association",
      },
      nextCursor,
    );
  const entry = await lookup.readEntry("game", internalId);
  if (entry?.league !== "mlb" || entry.type !== "game" || entry.vendors?.mlb !== id)
    return {
      cursor: key,
      done: true,
      receipt: describeUnavailableEvidence("association_mismatch", at, { ...scope, ...counts }),
    };
  const evidence = classifyCandidate(
    { vendorId: id, facts: entry.facts },
    catalogs,
    requestedYears,
  );
  return {
    cursor: key,
    done: true,
    receipt: {
      ...snapshot,
      examined: 1,
      absentAssociations: 0,
      unresolved: Number(
        !!(
          evidence.classification === "unresolved" ||
          evidence.unresolvedFields?.length ||
          evidence.missingRetainedFields?.length
        ),
      ),
      classification: evidence.classification,
      reason: evidence.reason ?? null,
      inconsistentFields: evidence.inconsistentFields ?? [],
      unresolvedFields: evidence.unresolvedFields ?? [],
      missingRetainedFields: evidence.missingRetainedFields ?? [],
      providerGameObserved,
      providerStarterObserved: roles.some((role) => role.starter),
      selection: "rotation_starter_with_typed_game_association",
      consistency: "same_transaction",
    },
  };
}
