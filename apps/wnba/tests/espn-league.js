import { listSeasonMonths, wnba } from "../worker/src/espn-season.js";
import { createSnapshotLoader } from "../worker/src/snapshot.js";
import { SeasonStore } from "../worker/src/store.js";
import { createFakeEspn, createMonth, rewindSeason } from "./espn-fake.js";

/** @type {import("../../../tests/espn-store.js").EspnLeague} */
export const ESPN_WNBA = {
  name: "wnba",
  league: wnba,
  listSeasonMonths,
  createFakeEspn,
  createMonth,
  rewindSeason,
  createStoreLoader: createSnapshotLoader,
  SeasonStore,
  season: 2026,
  espnYear: 2026,
  duringFinals: Date.parse("2026-10-18T16:00Z"),
  finalsDays: ["20261017", "20261018"],
  afterSeason: Date.parse("2026-12-20T12:00Z"),
  nextSeason: { season: 2027, start: "2027-05-15T23:30Z", away: "ATL", home: "WAS" },
  standingsTables: { standings: "standings", "league-standings": "leagueStandings" },
  counts: { series: 7, standings: 15, schedule: 356 },
};
