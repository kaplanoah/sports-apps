import { trimEspnStandings } from "../../../../shared/worker/espn-standings.js";
import { ESPN_HEADERS } from "../../worker/src/espn.js";
import { wnba } from "../../worker/src/espn-season.js";
import { recordEspnSeason } from "../../../../tests/espn-recording.js";

// Records the WNBA's season from ESPN as the store would keep it: the league-wide and conference
// standings, and each month's scoreboard.
await recordEspnSeason({
  directory: import.meta.dirname,
  headers: ESPN_HEADERS,
  nameMonthRequest: wnba.nameMonthRequest,
  recordStandings: async (season, fetchJson) => {
    const [league, conferences] = await Promise.all(
      [true, false].map(async (isLeagueWide) =>
        trimEspnStandings(await fetchJson(wnba.nameStandingsRequest(season, { isLeagueWide }))),
      ),
    );
    return { league, conferences };
  },
});
