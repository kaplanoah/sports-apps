import { readIndependentEvidence, isAdmittedCompetition } from "./adapters/identity-evidence.js";

export const EVIDENCE_CLASSIFICATIONS = {
  coherent: "coherent supported",
  inconsistent: "inconsistent supported",
  excluded: "excluded competition",
  unresolved: "unresolved",
};
export const EVIDENCE_REASONS = {
  identityUnavailable: "independent_identity_unavailable",
  incompleteRecord: "incomplete_provider_record",
  conflictingRecords: "conflicting_provider_records",
  excludedCompetition: "outside_admitted_mlb_competition",
  seasonOutsideScope: "season_outside_examined_scope",
  matchupNotAdmitted: "matchup_not_admitted",
  factUnavailable: "provider_fact_unavailable",
  retainedFactsUnavailable: "retained_facts_unavailable",
  freshnessUnverified: "mutable_fact_freshness_unverified",
  retainedFactsIncomplete: "retained_facts_incomplete",
};

/** @param {string} reason */
const describeUnresolved = (reason) => ({
  classification: EVIDENCE_CLASSIFICATIONS.unresolved,
  reason,
});
const REQUIRED_FACTS = ["season", "date", "away", "home"];
export const EVIDENCE_FACT_FIELDS = [...REQUIRED_FACTS, "start"];

/** @param {any} candidate @param {any[]} catalogs @param {number[]} admittedSeasons */
export function classifyCandidate(candidate, catalogs, admittedSeasons) {
  const evidence = [];
  let malformed = false;
  for (const catalog of catalogs) {
    const source = readIndependentEvidence(catalog, candidate.vendorId);
    malformed ||= source.malformed;
    evidence.push(...source.evidence);
  }
  if (malformed) return describeUnresolved(EVIDENCE_REASONS.incompleteRecord);
  if (!evidence.length) return describeUnresolved(EVIDENCE_REASONS.identityUnavailable);
  const signatures = new Set(evidence.map((game) => JSON.stringify(game)));
  if (signatures.size !== 1) return describeUnresolved(EVIDENCE_REASONS.conflictingRecords);
  const game = evidence[0];
  if (!isAdmittedCompetition(game)) {
    return {
      classification: EVIDENCE_CLASSIFICATIONS.excluded,
      reason: EVIDENCE_REASONS.excludedCompetition,
    };
  }
  if (!admittedSeasons.includes(game.season))
    return describeUnresolved(EVIDENCE_REASONS.seasonOutsideScope);
  const facts = {
    season: game.season,
    date: game.date,
    away: game.away,
    home: game.home,
    start: game.start,
  };
  if (!facts.away || !facts.home) return describeUnresolved(EVIDENCE_REASONS.matchupNotAdmitted);
  const comparedFields = [];
  const differences = [];
  for (const field of EVIDENCE_FACT_FIELDS) {
    if (candidate.facts?.[field] === undefined) continue;
    if (facts[field] === undefined) return describeUnresolved(EVIDENCE_REASONS.factUnavailable);
    comparedFields.push(field);
    const agrees =
      field === "start"
        ? Number.isFinite(Date.parse(candidate.facts[field])) &&
          Date.parse(candidate.facts[field]) === Date.parse(facts[field])
        : candidate.facts[field] === facts[field];
    if (!agrees) differences.push(field);
  }
  if (!comparedFields.length) return describeUnresolved(EVIDENCE_REASONS.retainedFactsUnavailable);
  const inconsistentFields = differences.filter((field) => field === "season");
  const unresolvedFields = differences.filter((field) => field !== "season");
  const missingRetainedFields = REQUIRED_FACTS.filter(
    (field) => candidate.facts?.[field] === undefined,
  );
  if (!inconsistentFields.length && (missingRetainedFields.length || unresolvedFields.length))
    return {
      ...describeUnresolved(
        unresolvedFields.length
          ? EVIDENCE_REASONS.freshnessUnverified
          : EVIDENCE_REASONS.retainedFactsIncomplete,
      ),
      missingRetainedFields,
      unresolvedFields,
    };
  return {
    classification: inconsistentFields.length
      ? EVIDENCE_CLASSIFICATIONS.inconsistent
      : EVIDENCE_CLASSIFICATIONS.coherent,
    comparedFields,
    inconsistentFields,
    unresolvedFields,
    missingRetainedFields,
  };
}
