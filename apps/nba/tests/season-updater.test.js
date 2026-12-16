import test from "node:test";
import assert from "node:assert/strict";
import { buildSnapshot } from "../worker/src/adapters/nba.js";
import {
  describeSnapshotStatus,
  loadCurrentSnapshot,
  saveSnapshot,
} from "../worker/src/season-updater.js";
import { createDocs } from "../../../tests/job-context.js";
import { testSeasonUpdater } from "../../../tests/season-updater-contract.js";
import { nameSchedulePath, nameSeasonPath } from "../../../shared/page/store-path.js";
import { SEASON } from "./espn-fake.js";

const MONTHS = Object.values(SEASON.months);
const GAME_IDS = new Map(
  MONTHS.flatMap((month) => month.events).map((event) => [event.id, `game-${event.id}`]),
);
const SNAPSHOT = buildSnapshot(
  { months: MONTHS, days: [], standings: SEASON.standings },
  { season: 2025, gameIds: GAME_IDS, now: Date.parse("2026-12-16T12:00Z") },
);

testSeasonUpdater({
  snapshot: SNAPSHOT,
  saveSnapshot,
  omitStandings: (snapshot) => ({ ...snapshot, standings: [], missing: ["standings"] }),
  advanceStandings: (snapshot) => ({
    ...snapshot,
    standings: snapshot.standings.map((row, index) =>
      index === 0 ? { ...row, wins: row.wins + 1 } : row,
    ),
  }),
});

/**
 * A loader whose seasons each list their games or not, noting each season it loads.
 * @param {Record<number, boolean>} listed
 */
function createLoader(listed) {
  /** @type {number[]} */
  const loaded = [];
  /** @param {number} season */
  const loadSnapshot = async (season) => {
    loaded.push(season);
    return { season, listsSeason: listed[season] ?? false };
  };
  return { loadSnapshot, loaded };
}

const AUGUST_2026 = Date.parse("2026-08-15T16:00Z");

test("the season starting this year is current once ESPN lists its games", async () => {
  const { loadSnapshot, loaded } = createLoader({ 2025: true, 2026: true });
  assert.equal((await loadCurrentSnapshot(loadSnapshot, AUGUST_2026)).season, 2026);
  assert.deepEqual(loaded, [2026]);
});

test("until ESPN lists the season starting this year, the one that started last year is current", async () => {
  const { loadSnapshot, loaded } = createLoader({ 2025: true });
  assert.equal((await loadCurrentSnapshot(loadSnapshot, AUGUST_2026)).season, 2025);
  assert.deepEqual(loaded, [2026, 2025]);
});

test("the year starts on its Eastern day", async () => {
  const { loadSnapshot, loaded } = createLoader({ 2025: true, 2026: true });
  await loadCurrentSnapshot(loadSnapshot, Date.parse("2026-01-01T03:00Z"));
  assert.deepEqual(loaded, [2025]);
});

test("with neither season listed, there's no current season to save", async () => {
  const { loadSnapshot } = createLoader({});
  await assert.rejects(loadCurrentSnapshot(loadSnapshot, AUGUST_2026), /2025 or 2026 season/);
});

/** @param {any[]} games @param {string} id */
const omitGame = (games, id) => games.filter((game) => game.id !== id);

/** @param {any} snapshot @param {string} id */
const dropGame = (snapshot, id) => ({
  ...snapshot,
  games: omitGame(snapshot.games, id),
  nearestGames: omitGame(snapshot.nearestGames, id),
  schedule: omitGame(snapshot.schedule, id),
});

const FINALS_GAME = "game-401859967";

test("a game ESPN stops listing is taken away once every month answered", async () => {
  const docs = createDocs();
  await saveSnapshot(docs, SNAPSHOT);
  await saveSnapshot(docs, dropGame(SNAPSHOT, FINALS_GAME));
  const record = await docs.read(nameSeasonPath(2025));
  const schedule = await docs.read(nameSchedulePath(2025));
  assert.ok(!record.games.some((/** @type {any} */ game) => game.id === FINALS_GAME));
  assert.ok(!schedule.games.some((/** @type {any} */ game) => game.id === FINALS_GAME));
});

test("a month ESPN's kept answer stands in for keeps every game saved", async () => {
  const docs = createDocs();
  await saveSnapshot(docs, SNAPSHOT);
  await saveSnapshot(docs, {
    ...dropGame(SNAPSHOT, FINALS_GAME),
    failures: { months: "ESPN answered 503" },
  });
  const schedule = await docs.read(nameSchedulePath(2025));
  assert.ok(schedule.games.some((/** @type {any} */ game) => game.id === FINALS_GAME));
});

test("the status names each read ESPN didn't answer, in the order of its reads", () => {
  assert.deepEqual(
    describeSnapshotStatus({
      missing: ["standings"],
      failures: { standings: "ESPN answered 503", months: "ESPN answered 500" },
    }),
    {
      error: "nba_feeds_missing",
      detail: "standings",
      reasons: "months: ESPN answered 500; standings: ESPN answered 503",
    },
  );
  assert.deepEqual(describeSnapshotStatus({ missing: [], failures: {} }), {
    error: "",
    detail: "",
    reasons: "",
  });
});
