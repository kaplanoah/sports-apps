import fs from "node:fs";
import path from "node:path";
import { nameEspnSummaryRequest } from "../../../../shared/worker/espn-adapter.js";
import { fetchEspnJson, trimEspnSummary } from "../../../../tests/espn-recording.js";

// Records ESPN's summary of a game under way, `<event id>`, trimmed to what its box score reads, with
// each team's timeouts left and bonus, which ESPN gives only while a game is on. Pick a game whose
// one team is in the bonus and the other isn't.

async function recordFixture() {
  const eventId = process.argv[2];
  if (!eventId) throw new Error(`usage: node ${path.relative(".", process.argv[1])} <event id>`);
  const summary = await fetchEspnJson(nameEspnSummaryRequest("basketball/nba", eventId));
  const recordedAt = new Date().toISOString();
  const file = path.join(import.meta.dirname, `${recordedAt.slice(0, 10)}-espn-live-game.json`);
  fs.writeFileSync(
    file,
    JSON.stringify({ recordedAt, eventId, summary: trimEspnSummary(summary) }),
  );
  console.log(`Wrote ${file}`);
}

recordFixture().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
