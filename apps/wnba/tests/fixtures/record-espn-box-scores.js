import fs from "node:fs";
import path from "node:path";
import { trimEspnSummary } from "../../../../tests/espn-recording.js";
import { recordEspnGame } from "./espn-recording.js";

// Records what the box score reads from ESPN for two finals 2026-10-01-games.json holds: each day's
// scoreboard and each game's summary, trimmed to what the Worker reads.

const GAMES = {
  1042600122: { away: "LVA", home: "IND", start: "2026-09-29T22:30:00Z" },
  1042600112: { away: "GSV", home: "DAL", start: "2026-10-01T01:00:00Z" },
};

async function recordFixture() {
  const games = {};
  for (const [id, game] of Object.entries(GAMES))
    games[id] = await recordEspnGame(game, trimEspnSummary);
  const recordedAt = new Date().toISOString();
  const file = path.join(import.meta.dirname, `${recordedAt.slice(0, 10)}-espn-box-scores.json`);
  fs.writeFileSync(file, JSON.stringify({ recordedAt, games }));
  console.log(`Wrote ${file}`);
}

recordFixture().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
