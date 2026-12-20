import fs from "node:fs";
import path from "node:path";
import { recordEspnGame } from "./espn-recording.js";

// Records what the box score reads from ESPN for two finals 2026-10-01-games.json holds: each day's
// scoreboard and each game's summary, trimmed to what the Worker reads.

const GAMES = {
  1042600122: { away: "LVA", home: "IND", start: "2026-09-29T22:30:00Z" },
  1042600112: { away: "GSV", home: "DAL", start: "2026-10-01T01:00:00Z" },
};

// The team stats the box score reads, by ESPN's names.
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

const trimCompetition = ({ status, competitors }) => ({
  status: { type: { state: status.type.state, completed: status.type.completed } },
  competitors: competitors.map(({ homeAway, team, score, linescores }) => ({
    homeAway,
    team: { id: team.id },
    score,
    linescores: (linescores ?? []).map(({ displayValue }) => ({ displayValue })),
  })),
});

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

const trimSummary = ({ header, boxscore, plays }) => ({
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

async function recordFixture() {
  const games = {};
  for (const [id, game] of Object.entries(GAMES))
    games[id] = await recordEspnGame(game, trimSummary);
  const recordedAt = new Date().toISOString();
  const file = path.join(import.meta.dirname, `${recordedAt.slice(0, 10)}-espn-box-scores.json`);
  fs.writeFileSync(file, JSON.stringify({ recordedAt, games }));
  console.log(`Wrote ${file}`);
}

recordFixture().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
