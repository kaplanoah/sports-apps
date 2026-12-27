import { isRotationKey } from "./adapters/rotations.js";
import { readSeriesFacts } from "../../page/js/bracket-rules.js";
import {
  readEvidenceCohort,
  describeUnavailableEvidence,
  EVIDENCE_VERSION,
  EVIDENCE_POPULATION_LIMIT,
  isEvidenceSourceKey,
  readEvidenceSourceValue,
} from "./identity-evidence.js";

/** @type {import("../../../../shared/worker/identity-documents.js").IdentityPolicy} */
export const identityPolicy = {
  league: "mlb",
  vendor: "mlb",
  auditVersionOffset: 1,
  // An alarm comes about every two minutes between seasons, so a step's size sets how soon the
  // ledger's coverage is known, which moving to the store's own IDs waits on.
  auditPace: { perRun: 100, perDay: 75_000 },
  evidence: {
    read: readEvidenceCohort,
    unavailable: describeUnavailableEvidence,
    version: EVIDENCE_VERSION,
    limit: EVIDENCE_POPULATION_LIMIT,
    isSourceKey: isEvidenceSourceKey,
    readSourceValue: readEvidenceSourceValue,
  },
  readChildType: (key, field) => (isRotationKey(key) && field === "games" ? "player" : null),
  gameFactFields: ["season", "round", "league"],
  readGameFacts: (game, season) => ({
    ...(season && { season }),
    ...(game.series && readSeriesFacts(game.series)),
  }),
  readSeriesFacts,
};
