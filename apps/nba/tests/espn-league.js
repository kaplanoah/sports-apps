import { listSeasonMonths, nba } from "../worker/src/espn-season.js";
import { SeasonStore } from "../worker/src/store.js";
import { createFakeEspn, createMonth, rewindSeason } from "./espn-fake.js";

/** @type {import("../../../tests/espn-store.js").EspnLeague} */
export const ESPN_NBA = {
  name: "nba",
  league: nba,
  listSeasonMonths,
  createFakeEspn,
  createMonth,
  rewindSeason,
  createStoreLoader: nba.createSnapshotLoader,
  SeasonStore,
  season: 2025,
  espnYear: 2026,
  duringFinals: Date.parse("2026-06-05T16:00Z"),
  finalsDays: ["20260604", "20260605"],
  afterSeason: Date.parse("2026-08-15T16:00Z"),
  nextSeason: { season: 2026, start: "2026-10-20T23:30Z", away: "SAC", home: "MIL" },
  standingsTables: { standings: "standings" },
  counts: { series: 15, standings: 30, schedule: 1326 },
};
