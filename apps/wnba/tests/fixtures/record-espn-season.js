import fs from "node:fs";
import path from "node:path";
import { trimEspnStandings, trimNetworkAnswer } from "../../../../shared/worker/espn-adapter.js";
import { ESPN_STANDINGS_REQUEST, NETWORKS_REQUEST } from "../../worker/src/adapters/wnba.js";
import { fetchEspnJson } from "./espn-recording.js";

// Records what the store reads of a season from ESPN while the league's feeds refuse it: the
// league-wide and conference standings, and each month's scoreboard, trimmed as the store keeps
// them. Run with NODE_USE_ENV_PROXY=1 behind a proxy.

/** @param {string} name @param {number} season @param {string[]} months */
async function recordFixture(name, season, months) {
  const [league, conferences] = await Promise.all(
    [true, false].map(async (isLeagueWide) =>
      trimEspnStandings(await fetchEspnJson(ESPN_STANDINGS_REQUEST(season, { isLeagueWide }))),
    ),
  );
  const answers = await Promise.all(
    months.map(async (month) => trimNetworkAnswer(await fetchEspnJson(NETWORKS_REQUEST(month)))),
  );
  const file = path.join(import.meta.dirname, `${name}.json`);
  const recording = {
    recordedAt: new Date().toISOString(),
    season,
    standings: { league, conferences },
    months: Object.fromEntries(months.map((month, index) => [month, answers[index]])),
  };
  fs.writeFileSync(file, JSON.stringify(recording));
  console.log(`Wrote ${file}`);
}

const [name, season, ...months] = process.argv.slice(2);
if (!name || !Number(season) || !months.length) {
  console.error(
    "usage: node apps/wnba/tests/fixtures/record-espn-season.js <name> <season> <yyyymm>...",
  );
  process.exit(1);
}
recordFixture(name, Number(season), months).catch((error) => {
  console.error(error.message);
  process.exit(1);
});
