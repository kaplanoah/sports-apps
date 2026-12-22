import fs from "node:fs";
import path from "node:path";
import { listTeamCodes } from "../../page/js/teams.js";
import { nameEspnRosterRequest } from "../../worker/src/adapters/espn-roster.js";
import { fetchEspnJsonAsWorker } from "./espn-recording.js";

// Records every team's roster for a season as ESPN answers it, trimmed to what the store reads of
// it. Run with NODE_USE_ENV_PROXY=1 behind a proxy.

/** @param {any} athlete */
const trimAthlete = ({
  id,
  firstName,
  lastName,
  displayName,
  jersey,
  position,
  height,
  dateOfBirth,
  college,
  birthPlace,
  citizenship,
  experience,
}) => ({
  id,
  firstName,
  lastName,
  displayName,
  jersey,
  position: { abbreviation: position?.abbreviation },
  height,
  dateOfBirth,
  college: college && { name: college.name },
  birthPlace: birthPlace && { country: birthPlace.country },
  citizenship,
  experience: experience && { years: experience.years },
});

/** @param {any} answer */
const trimRoster = ({ season, coach, athletes }) => ({
  season: { year: season?.year },
  coach: (coach ?? []).map((/** @type {any} */ { firstName, lastName }) => ({
    firstName,
    lastName,
  })),
  athletes: athletes.map(trimAthlete),
});

/**
 * @param {string} name
 * @param {number} season
 */
async function recordFixture(name, season) {
  const teams = listTeamCodes(season);
  const answers = await Promise.all(
    teams.map((team) => fetchEspnJsonAsWorker(nameEspnRosterRequest(team, season))),
  );
  const rosters = Object.fromEntries(
    teams.map((team, index) => [`${team}:${season}`, trimRoster(answers[index])]),
  );
  const file = path.join(import.meta.dirname, `${name}.json`);
  fs.writeFileSync(file, JSON.stringify({ recordedAt: new Date().toISOString(), rosters }));
  console.log(`Wrote ${file}`);
}

const [name, season] = process.argv.slice(2);
if (!name || !Number(season)) {
  console.error("usage: node apps/wnba/tests/fixtures/record-espn-rosters.js <name> <season>");
  process.exit(1);
}
recordFixture(name, Number(season)).catch((error) => {
  console.error(error.message);
  process.exit(1);
});
