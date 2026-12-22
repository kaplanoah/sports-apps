import fs from "node:fs";
import path from "node:path";
import { nameEspnStatsRequest } from "../../worker/src/adapters/espn-roster.js";
import { fetchEspnJsonAsWorker } from "./espn-recording.js";

// Records every player's regular season in each season asked for as ESPN's statistics answer it,
// trimmed to what the store reads of them. Run with NODE_USE_ENV_PROXY=1 behind a proxy.

/** @param {any} entry */
const trimEntry = ({ athlete, categories }) => ({
  athlete: {
    id: athlete.id,
    firstName: athlete.firstName,
    lastName: athlete.lastName,
    displayName: athlete.displayName,
    teamId: athlete.teamId,
  },
  categories: categories.map((/** @type {any} */ { name, values }) => ({ name, values })),
});

/** @param {any} answer */
const trimPage = ({ pagination, requestedSeason, categories, athletes }) => ({
  pagination: { pages: pagination.pages },
  requestedSeason: { year: requestedSeason.year },
  categories: categories.map((/** @type {any} */ { name, names }) => ({ name, names })),
  athletes: athletes.map(trimEntry),
});

/**
 * @param {string} name
 * @param {number[]} seasons
 */
async function recordFixture(name, seasons) {
  const answers = await Promise.all(
    seasons.map((season) => fetchEspnJsonAsWorker(nameEspnStatsRequest(season, 1))),
  );
  if (answers.some((answer) => answer.pagination.pages !== 1))
    throw new Error("A season's statistics take more than one page");
  const totals = Object.fromEntries(
    seasons.map((season, index) => [season, trimPage(answers[index])]),
  );
  const file = path.join(import.meta.dirname, `${name}.json`);
  fs.writeFileSync(file, JSON.stringify({ recordedAt: new Date().toISOString(), totals }));
  console.log(`Wrote ${file}`);
}

const [name, ...seasons] = process.argv.slice(2);
if (!name || !seasons.length || !seasons.every(Number)) {
  console.error("usage: node apps/wnba/tests/fixtures/record-espn-totals.js <name> <season>...");
  process.exit(1);
}
recordFixture(name, seasons.map(Number)).catch((error) => {
  console.error(error.message);
  process.exit(1);
});
