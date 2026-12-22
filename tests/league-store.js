import { GAME_FACT_FIELDS, readGameFacts } from "../shared/worker/basketball-season.js";
import { createSeasonStore } from "../shared/worker/season-store.js";

/**
 * What a store asks of a league that reads nothing and keeps only what a test writes.
 * @type {import("../shared/worker/season-store.js").League<any, any>}
 */
export const LEAGUE = {
  createLoadSnapshot: () => async () => ({ season: 2026 }),
  loadCurrentSnapshot: async () => ({ season: 2026 }),
  readUpdates: async () => null,
  saveSnapshot: async () => {},
  describeSnapshotStatus: () => ({}),
  choosePollDelay: () => 60_000,
  listNotifications: () => [],
};

/**
 * A league whose own IDs name its records, with ESPN's tied to them as a second vendor.
 * @type {import("../shared/worker/identity-documents.js").IdentityPolicy}
 */
const LEAGUE_POLICY = {
  league: "league",
  vendor: "league",
  gameFactFields: GAME_FACT_FIELDS,
  readGameFacts,
  readSeriesFacts: () => ({}),
};

export const LeagueStore = createSeasonStore({ identity: LEAGUE_POLICY, ...LEAGUE });
