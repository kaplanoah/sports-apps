import { readSeriesFacts } from "../../page/js/snapshot.js";
import { ESPN_VENDOR } from "../../../../shared/worker/espn-adapter.js";

const GAME_FACT_FIELDS = ["season", "isCupFinal", "round"];

// ESPN is the NBA's only source, so the store names each of its games by an id of its own, which
// ESPN's game is tied to as it's first seen.
/** @type {import("../../../../shared/worker/identity-documents.js").IdentityPolicy} */
export const identityPolicy = {
  league: "nba",
  vendor: ESPN_VENDOR,
  nativeIdMode: "internal",
  gameFactFields: GAME_FACT_FIELDS,
  readGameFacts: (game, season) =>
    Object.fromEntries(
      GAME_FACT_FIELDS.map((field) => [
        field,
        field === "season" ? (game.season ?? season) : game[field],
      ]).filter(([, value]) => value !== undefined && value !== null),
    ),
  readSeriesFacts,
};
