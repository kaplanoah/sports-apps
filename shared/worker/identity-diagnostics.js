// Bounded aggregate reads of stored identity problems without association or storage changes.
import { IDENTITY_TYPES } from "./sports-schema.js";
import { ESPN_VENDOR } from "./espn-adapter.js";
import { createIdentityLookup } from "./identity.js";

const PROBLEM_LIMIT = 50;

function classifyProblemReason(problem) {
  if (problem.reason) return problem.reason;
  if (problem.problem === "disputed") return "disputed_association";
  return "evidence_unavailable";
}

function groupProblems(problems, vendors) {
  const groups = new Map();
  for (const problem of problems) {
    const group = {
      vendor: vendors.includes(problem.vendor) ? problem.vendor : "other",
      type: IDENTITY_TYPES.includes(problem.type) ? problem.type : "other",
      problem: problem.problem ?? "other",
      reason: classifyProblemReason(problem),
    };
    const key = JSON.stringify(group);
    const previous = groups.get(key);
    groups.set(key, { ...group, count: (previous?.count ?? 0) + 1 });
  }
  return [...groups.values()].sort((first, second) =>
    JSON.stringify(first).localeCompare(JSON.stringify(second)),
  );
}

/**
 * @param {any} storage
 * @param {import("./identity-documents.js").IdentityPolicy} policy
 */
export async function readIdentityDiagnosis(storage, policy) {
  const vendors = [...new Set([policy.vendor, ...(policy.formerVendors ?? []), ESPN_VENDOR])];
  try {
    const { problems, truncated } = await createIdentityLookup(storage, policy.league).readProblems(
      PROBLEM_LIMIT,
      vendors,
    );
    return {
      available: true,
      sampled: problems.length,
      truncated,
      groups: groupProblems(problems, vendors),
    };
  } catch {
    return { available: false };
  }
}
