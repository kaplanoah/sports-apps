import { trimEspnStandings } from "../../../../shared/worker/espn-standings.js";
import { ESPN_STANDINGS_REQUEST, NETWORKS_REQUEST } from "../../worker/src/adapters/wnba.js";
import { ESPN_HEADERS } from "../../worker/src/wnba.js";
import { recordEspnSeason } from "../../../../tests/espn-recording.js";

// Records what the store reads of a season from ESPN while the league's feeds refuse it: the
// league-wide and conference standings, and each month's scoreboard.
await recordEspnSeason({
  directory: import.meta.dirname,
  headers: ESPN_HEADERS,
  nameMonthRequest: NETWORKS_REQUEST,
  recordStandings: async (season, fetchJson) => {
    const [league, conferences] = await Promise.all(
      [true, false].map(async (isLeagueWide) =>
        trimEspnStandings(await fetchJson(ESPN_STANDINGS_REQUEST(season, { isLeagueWide }))),
      ),
    );
    return { league, conferences };
  },
});
