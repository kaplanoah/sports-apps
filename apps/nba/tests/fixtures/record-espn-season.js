import fs from "node:fs";
import path from "node:path";
import { trimEspnStandings, trimNetworkAnswer } from "../../../../shared/worker/espn-adapter.js";
import { nameMonthRequest, nameStandingsRequest } from "../../worker/src/adapters/espn-season.js";

// Records a season from ESPN as the store would keep it: the conference standings and each month's
// scoreboard, trimmed. Run with NODE_USE_ENV_PROXY=1 behind a proxy.

/** @param {string} url */
async function fetchEspnJson(url) {
  const response = await fetch(url, { headers: { accept: "application/json" } });
  if (!response.ok) throw new Error(`${response.status} for ${url}`);
  return response.json();
}

/** @param {string} name @param {number} season @param {string[]} months */
async function recordFixture(name, season, months) {
  const standings = trimEspnStandings(await fetchEspnJson(nameStandingsRequest(season)));
  const answers = await Promise.all(
    months.map(async (month) => trimNetworkAnswer(await fetchEspnJson(nameMonthRequest(month)))),
  );
  const file = path.join(import.meta.dirname, `${name}.json`);
  const recording = {
    recordedAt: new Date().toISOString(),
    season,
    standings,
    months: Object.fromEntries(months.map((month, index) => [month, answers[index]])),
  };
  fs.writeFileSync(file, JSON.stringify(recording));
  console.log(`Wrote ${file}`);
}

const [name, season, ...months] = process.argv.slice(2);
if (!name || !Number(season) || !months.length) {
  console.error(
    "usage: node apps/nba/tests/fixtures/record-espn-season.js <name> <season> <yyyymm>...",
  );
  process.exit(1);
}
recordFixture(name, Number(season), months).catch((error) => {
  console.error(error.message);
  process.exit(1);
});
