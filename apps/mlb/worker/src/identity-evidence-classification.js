import { readIndependentEvidence, isAdmittedCompetition } from "./adapters/identity-evidence.js";

/** @param {string} reason */
const describeUnresolved = (reason) => ({ classification: "unresolved", reason });
const REQUIRED_FACTS = ["season", "date", "away", "home"];

/** @param {any} candidate @param {any[]} catalogs @param {number[]} admittedSeasons */
export function classifyCandidate(candidate, catalogs, admittedSeasons) {
  const evidence = [];
  let malformed = false;
  for (const catalog of catalogs) {
    const source = readIndependentEvidence(catalog, candidate.vendorId);
    malformed ||= source.malformed;
    evidence.push(...source.evidence);
  }
  if (malformed) return describeUnresolved("incomplete_provider_record");
  if (!evidence.length) return describeUnresolved("independent_identity_unavailable");
  const signatures = new Set(evidence.map((game) => JSON.stringify(game)));
  if (signatures.size !== 1) return describeUnresolved("conflicting_provider_records");
  const game = evidence[0];
  if (!isAdmittedCompetition(game)) {
    return { classification: "excluded competition", reason: "outside_admitted_mlb_competition" };
  }
  if (!admittedSeasons.includes(game.season))
    return describeUnresolved("season_outside_examined_scope");
  const facts = {
    season: game.season,
    date: game.date,
    away: game.away,
    home: game.home,
    start: game.start,
  };
  if (!facts.away || !facts.home) return describeUnresolved("matchup_not_admitted");
  const comparedFields = [];
  const differences = [];
  for (const field of [...REQUIRED_FACTS, "start"]) {
    if (candidate.facts?.[field] === undefined) continue;
    if (facts[field] === undefined) return describeUnresolved("provider_fact_unavailable");
    comparedFields.push(field);
    const agrees =
      field === "start"
        ? Number.isFinite(Date.parse(candidate.facts[field])) &&
          Date.parse(candidate.facts[field]) === Date.parse(facts[field])
        : candidate.facts[field] === facts[field];
    if (!agrees) differences.push(field);
  }
  if (!comparedFields.length) return describeUnresolved("retained_facts_unavailable");
  const inconsistentFields = differences.filter((field) => field === "season");
  const unresolvedFields = differences.filter((field) => field !== "season");
  const missingRetainedFields = REQUIRED_FACTS.filter(
    (field) => candidate.facts?.[field] === undefined,
  );
  if (!inconsistentFields.length && (missingRetainedFields.length || unresolvedFields.length))
    return {
      ...describeUnresolved(
        unresolvedFields.length ? "mutable_fact_freshness_unverified" : "retained_facts_incomplete",
      ),
      missingRetainedFields,
      unresolvedFields,
    };
  return {
    classification: inconsistentFields.length ? "inconsistent supported" : "coherent supported",
    comparedFields,
    inconsistentFields,
    unresolvedFields,
    missingRetainedFields,
  };
}
