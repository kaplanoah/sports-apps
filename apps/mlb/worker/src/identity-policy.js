import { isRotationKey } from "./adapters/rotations.js";
import { readSeriesFacts } from "../../page/js/bracket-rules.js";
import { readEvidenceCohort, describeUnavailableEvidence } from "./identity-evidence.js";
const LEAGUE = "mlb";

/** @type {import("../../../../shared/worker/identity-documents.js").IdentityPolicy} */
export const identityPolicy = {
  league: LEAGUE,
  vendor: "mlb",
  auditVersionOffset: 1,
  evidence: { league: LEAGUE, read: readEvidenceCohort, unavailable: describeUnavailableEvidence },
  readChildType: (key, field) => (isRotationKey(key) && field === "games" ? "player" : null),
  gameFactFields: ["season", "round", "league"],
  readGameFacts: (game, season) => ({
    ...(season && { season }),
    ...(game.series && readSeriesFacts(game.series)),
  }),
  readSeriesFacts,
};
