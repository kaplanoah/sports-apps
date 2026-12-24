import { readCurrentSeason } from "../../../../shared/worker/store-reads.js";
import { createIdentityLookup } from "../../../../shared/worker/identity.js";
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
 * @param {string} after
 * @param {number} at
 */
export async function readEvidenceCohort(reader, after, at) {
  const sources = await reader.list({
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
  const result = (receipt) => ({ cursor: key, done: false, receipt });
  if (!rotationScope)
    return result(describeUnavailableEvidence("rotation_evidence_unavailable", at));
  const current = await readCurrentSeason((name) => reader.get(name));
  if (!Number.isInteger(current))
    return result(describeUnavailableEvidence("current_season_unavailable", at));
  const requestedYears = [
    ...new Set([rotationScope.season, Math.min(rotationScope.season + 1, current), current]),
  ].sort();
  const catalogs = [];
  const capturedAt = [];
  const unavailableYears = [];
  const availableYears = [];
  for (const season of requestedYears) {
    const requestPath = listMlbRequests(season, at).seasonGames;
    const catalogKey = nameStoredFeedKey(await nameFeedKey("seasonGames", requestPath));
    const catalog = readCatalog(await reader.get(catalogKey), at, requestPath, season);
    if (
      !catalog ||
      (await readScheduleRevision({ read: (name) => reader.get(name) }, season)) === null
    ) {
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
      capturedAt,
      completeness: "not_established",
      freshness: "retained_not_refetched",
    },
  };
  if (!catalogs.length)
    return result(describeUnavailableEvidence("retained_catalog_unavailable", at, scope));
  const candidates = selectRotationCandidates(rotationScope.ids, catalogs);
  const lookup = createIdentityLookup(reader, "mlb");
  let selected = 0;
  for (const id of candidates) {
    selected++;
    const internalId = await lookup.read("game", "mlb", id);
    if (!internalId) continue;
    const entry = await lookup.readEntry("game", internalId);
    if (entry?.league !== "mlb" || entry.type !== "game" || entry.vendors?.mlb !== id)
      return {
        cursor: key,
        done: true,
        receipt: describeUnavailableEvidence("association_mismatch", at, { ...scope, selected }),
      };
    const evidence = classifyCandidate(
      { vendorId: id, facts: entry.facts },
      catalogs,
      requestedYears,
    );
    const roles = catalogs.map((catalog) => describeRoles(catalog.games, id));
    return {
      cursor: key,
      done: true,
      receipt: {
        available: true,
        observedAt: at,
        ...scope,
        selected,
        examined: 1,
        absentAssociations: selected - 1,
        unexamined: rotationScope.ids.length - selected,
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
        providerGameObserved: roles.some((role) => role.game),
        providerStarterObserved: roles.some((role) => role.starter),
        selection: "rotation_starter_with_typed_game_association",
        consistency: "same_transaction",
        populationUnexamined: null,
        populationComplete: false,
        acceptanceEstablished: false,
      },
    };
  }
  return result({
    available: true,
    observedAt: at,
    ...scope,
    selected,
    examined: 0,
    absentAssociations: selected,
    unexamined: rotationScope.ids.length - selected,
    unresolved: 0,
    reason: "no_typed_game_overlap_in_selected_candidates",
    populationUnexamined: null,
    populationComplete: false,
    acceptanceEstablished: false,
  });
}
