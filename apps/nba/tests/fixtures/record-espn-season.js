import { trimEspnStandings } from "../../../../shared/worker/espn-standings.js";
import { nba } from "../../worker/src/espn-season.js";
import { recordEspnSeason } from "../../../../tests/espn-recording.js";

// Records the NBA's season from ESPN as the store would keep it: the conference standings and each
// month's scoreboard.
await recordEspnSeason({
  directory: import.meta.dirname,
  nameMonthRequest: nba.nameMonthRequest,
  recordStandings: async (season, fetchJson) => ({
    conferences: trimEspnStandings(await fetchJson(nba.nameStandingsRequest(season))),
  }),
});
