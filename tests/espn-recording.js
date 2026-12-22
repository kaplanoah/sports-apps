// What each league's ESPN recorders share: reading ESPN's JSON, recording a season as the store
// keeps it, its standings and each month's scoreboard, trimmed, and trimming a game's summary to
// what its box score and lead read. Run a recorder with NODE_USE_ENV_PROXY=1 behind a proxy.
import fs from "node:fs";
import path from "node:path";
import { trimNetworkAnswer } from "../shared/worker/espn-adapter.js";

/** @typedef {(url: string) => Promise<any>} FetchJson */

/**
 * @param {string} url
 * @param {Record<string, string>} [headers]
 */
export async function fetchEspnJson(url, headers = { accept: "application/json" }) {
  const response = await fetch(url, { headers });
  if (!response.ok) throw new Error(`${response.status} for ${url}`);
  return response.json();
}

/**
 * The recording the command line asks for: its file's name, the season, and its months.
 * @returns {{ name: string, season: number, months: string[] } | null}
 */
function readSeasonRequest() {
  const [name, season, ...months] = process.argv.slice(2);
  if (!name || !Number(season) || !months.length) return null;
  return { name, season: Number(season), months };
}

/**
 * @param {{ nameMonthRequest: (month: string) => string, recordStandings: (season: number, fetchJson: FetchJson) => Promise<unknown> }} league
 * @param {{ season: number, months: string[] }} request
 * @param {FetchJson} fetchJson
 */
async function fetchSeason(league, { season, months }, fetchJson) {
  const [standings, ...answers] = await Promise.all([
    league.recordStandings(season, fetchJson),
    ...months.map(async (month) =>
      trimNetworkAnswer(await fetchJson(league.nameMonthRequest(month))),
    ),
  ]);
  return {
    recordedAt: new Date().toISOString(),
    season,
    standings,
    months: Object.fromEntries(months.map((month, index) => [month, answers[index]])),
  };
}

/**
 * Records the season the command line names, `<name> <season> <yyyymm>...`, as `<name>.json` in the
 * league's fixtures.
 * @param {object} league
 * @param {string} league.directory the league's fixtures
 * @param {Record<string, string>} [league.headers] what ESPN is asked with
 * @param {(month: string) => string} league.nameMonthRequest a month's scoreboard
 * @param {(season: number, fetchJson: FetchJson) => Promise<unknown>} league.recordStandings the
 *   season's standings, trimmed
 */
export async function recordEspnSeason(league) {
  const request = readSeasonRequest();
  if (!request) {
    console.error(`usage: node ${path.relative(".", process.argv[1])} <name> <season> <yyyymm>...`);
    process.exit(1);
  }
  try {
    const fetchJson = (/** @type {string} */ url) => fetchEspnJson(url, league.headers);
    const recording = await fetchSeason(league, request, fetchJson);
    const file = path.join(league.directory, `${request.name}.json`);
    fs.writeFileSync(file, JSON.stringify(recording));
    console.log(`Wrote ${file}`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  }
}

// The team stats a box score reads, by ESPN's names.
const TEAM_STATS = [
  "fieldGoalsMade-fieldGoalsAttempted",
  "threePointFieldGoalsMade-threePointFieldGoalsAttempted",
  "freeThrowsMade-freeThrowsAttempted",
  "assists",
  "totalTurnovers",
  "pointsInPaint",
  "largestLead",
  "leadChanges",
];

// A live game's competition and teams also carry each team's timeouts left and bonus.
/** @param {any} competition */
const trimCompetition = ({ status, timeoutsAvailable, competitors }) => ({
  status: { type: { state: status.type.state, completed: status.type.completed } },
  timeoutsAvailable,
  competitors: competitors.map(
    ({ homeAway, team, score, linescores, timeoutsRemaining, fouls }) => ({
      homeAway,
      team: { id: team.id },
      score,
      linescores: (linescores ?? []).map(({ displayValue }) => ({ displayValue })),
      timeoutsRemaining,
      fouls: fouls && { bonusState: fouls.bonusState },
    }),
  ),
});

/** @param {any} boxscore */
const trimBoxScore = ({ teams, players }) => ({
  teams: teams.map(({ team, statistics }) => ({
    team: { id: team.id },
    statistics: statistics
      .filter(({ name }) => TEAM_STATS.includes(name))
      .map(({ name, displayValue }) => ({ name, displayValue })),
  })),
  players: players.map(({ team, statistics }) => ({
    team: { id: team.id },
    statistics: statistics.map(({ keys, athletes }) => ({
      keys,
      athletes: athletes.map(({ athlete, starter, didNotPlay, stats }) => ({
        athlete: { id: athlete.id, displayName: athlete.displayName, jersey: athlete.jersey },
        starter,
        didNotPlay,
        stats,
      })),
    })),
  })),
});

/**
 * ESPN's summary of a game, trimmed to what its box score reads.
 * @param {any} summary
 */
export const trimEspnSummary = ({ header, boxscore, plays }) => ({
  header: { competitions: header.competitions.map(trimCompetition) },
  boxscore: trimBoxScore(boxscore),
  plays: plays.map(({ type, team, period, clock, awayScore, homeScore, scoringPlay }) => ({
    type: { text: type?.text },
    team: team && { id: team.id },
    period: { number: period.number },
    clock: { displayValue: clock.displayValue },
    awayScore,
    homeScore,
    scoringPlay,
  })),
});
