import { isRotationKey } from "./adapters/rotations.js";
import { readSeriesFacts } from "../../page/js/bracket-rules.js";
import { readGameEvidence } from "./identity-evidence.js";

/** @type {import("../../../../shared/worker/identity-documents.js").IdentityPolicy} */
export const identityPolicy = {
  league: "mlb",
  vendor: "mlb",
  auditVersionOffset: 1,
  readGameEvidence,
  readChildType: (key, field) => (isRotationKey(key) && field === "games" ? "player" : null),
  gameFactFields: ["season", "round", "league"],
  readGameFacts: (game, season) => ({
    ...(season && { season }),
    ...(game.series && readSeriesFacts(game.series)),
  }),
  readSeriesFacts,
};
