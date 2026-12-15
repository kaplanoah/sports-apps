import { test } from "node:test";
import assert from "node:assert/strict";
import { fetchBoxScore, fetchPreview } from "../page/js/game-details-fetch.js";

const PAGE = "https://wnba-app.example/k3y/";

// Stand-ins for the browser: the page's address, and a Worker that answers each read in turn.
function startWorker(...bodies) {
  const reads = [];
  globalThis.location = /** @type {any} */ ({ href: PAGE });
  globalThis.fetch = /** @type {any} */ (
    async (url) => {
      reads.push(new URL(String(url)));
      return new Response(JSON.stringify(bodies.shift()));
    }
  );
  return reads;
}

// A past season's game, as the season's schedule keeps it.
const GAME = /** @type {any} */ ({
  id: "game-a",
  season: 2025,
  start: "2025-06-30T00:30:00Z",
  away: { team: "LVA" },
  home: { team: "NYL" },
});
const NAMED = { id: "game-a", away: "LVA", home: "NYL", start: "2025-06-30T00:30:00Z" };

test("a box score read names the game's stored season beside its ID", async () => {
  const reads = startWorker({ id: "game-a" });

  await fetchBoxScore(GAME);
  const [read] = reads;

  assert.equal(read.pathname, "/k3y/box-score");
  assert.deepEqual(Object.fromEntries(read.searchParams), { ...NAMED, season: "2025" });
});

test("a preview read names the game's stored season and its teams", async () => {
  const reads = startWorker({ season: 2025, away: "LVA", home: "NYL" });

  await fetchPreview(GAME);
  const [read] = reads;

  assert.equal(read.pathname, "/k3y/preview");
  assert.deepEqual(Object.fromEntries(read.searchParams), {
    season: "2025",
    away: "LVA",
    home: "NYL",
  });
});
