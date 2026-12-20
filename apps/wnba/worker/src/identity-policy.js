import { readSeriesFacts } from "../../page/js/snapshot.js";
import { ESPN_VENDOR } from "../../../../shared/worker/espn-adapter.js";

const GAME_FACT_FIELDS = ["season", "isCupFinal", "round"];

// ESPN is the WNBA's source, so the store names each game and player by an id of its own, which
// ESPN's is tied to as it's first seen. The league's own feeds refuse the store, but the ids it
// named records by stay in the ledger: they register the records they named, a record ESPN names
// first takes the league's entry that matches it, and an old link by the league's id still opens.
/** @type {import("../../../../shared/worker/identity-documents.js").IdentityPolicy} */
export const identityPolicy = {
  league: "wnba",
  vendor: ESPN_VENDOR,
  formerVendors: ["wnba"],
  storeIdMode: "internal",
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
