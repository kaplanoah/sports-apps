import fs from "node:fs";
import path from "node:path";
import { recordEspnGame } from "./espn-recording.js";

// Records ESPN's box score of each playoff final of the afternoon in
// 2026-09-30-afternoon-season.json that record-espn-box-scores.js doesn't, trimmed to each
// player's line, so the browser tests' store keeps a box score for every final its players'
// numbers count. Run with NODE_USE_ENV_PROXY=1 behind a proxy.

const GAMES = {
  1042600101: { away: "NYL", home: "MIN", start: "2026-09-27T18:00:00Z" },
  1042600121: { away: "IND", home: "LVA", start: "2026-09-27T20:00:00Z" },
  1042600131: { away: "WAS", home: "ATL", start: "2026-09-27T23:00:00Z" },
  1042600111: { away: "DAL", home: "GSV", start: "2026-09-28T01:00:00Z" },
  1042600102: { away: "MIN", home: "NYL", start: "2026-09-30T00:30:00Z" },
};

const trimCompetition = ({ status, competitors }) => ({
  status: { type: { state: status.type.state, completed: status.type.completed } },
  competitors: competitors.map(({ homeAway, team, score, linescores }) => ({
    homeAway,
    team: { id: team.id },
    score,
    linescores: (linescores ?? []).map(({ displayValue }) => ({ displayValue })),
  })),
});

const trimSummary = ({ header, boxscore }) => ({
  header: { competitions: header.competitions.map(trimCompetition) },
  boxscore: {
    players: boxscore.players.map(({ team, statistics: [lines] }) => ({
      team: { id: team.id },
      statistics: [
        {
          keys: lines.keys,
          athletes: lines.athletes.map(({ athlete, starter, didNotPlay, stats }) => ({
            athlete: { id: athlete.id, displayName: athlete.displayName, jersey: athlete.jersey },
            starter,
            didNotPlay,
            stats,
          })),
        },
      ],
    })),
  },
});

async function recordFixture() {
  const games = {};
  for (const [id, game] of Object.entries(GAMES)) {
    const { summary } = await recordEspnGame(game, trimSummary);
    games[id] = summary;
  }
  const recordedAt = new Date().toISOString();
  const file = path.join(
    import.meta.dirname,
    `${recordedAt.slice(0, 10)}-espn-playoff-finals.json`,
  );
  fs.writeFileSync(file, JSON.stringify({ recordedAt, games }));
  console.log(`Wrote ${file}`);
}

recordFixture().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
