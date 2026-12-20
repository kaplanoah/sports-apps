import test from "node:test";
import assert from "node:assert/strict";
import {
  createStoreIds,
  listSeasonGames,
  readGameFacts,
  renameSeasonGames,
} from "../shared/worker/basketball-season.js";

const createGame = (id) => ({ id, start: "2026-06-01T23:00:00Z", state: "pre" });

const SNAPSHOT = {
  season: 2026,
  schedule: [createGame("1"), createGame("2"), createGame("3")],
  games: [createGame("2")],
  nearestGames: [createGame("1"), createGame("3")],
  series: [
    { id: "1-1", nextGame: { id: "2", start: "2026-06-01T23:00:00Z" } },
    { id: "1-2", nextGame: null },
  ],
  behindGames: ["3"],
  followedBehindGames: [createGame("3")],
};

const IDS = new Map([
  ["1", "g_000000000001"],
  ["2", "g_000000000002"],
  ["3", "g_000000000003"],
]);

test("every game a season names is listed, from each part that names one", () => {
  assert.deepEqual(
    listSeasonGames(SNAPSHOT).map((game) => game.id),
    ["1", "2", "3", "2", "1", "3", "3", "2"],
  );
});

test("a season's games take the store's ids in every part that names one, and nothing else changes", () => {
  const renamed = renameSeasonGames(SNAPSHOT, IDS);
  const named = (game) => IDS.get(game.id);
  assert.deepEqual(renamed, {
    ...SNAPSHOT,
    schedule: SNAPSHOT.schedule.map((game) => ({ ...game, id: named(game) })),
    games: SNAPSHOT.games.map((game) => ({ ...game, id: named(game) })),
    nearestGames: SNAPSHOT.nearestGames.map((game) => ({ ...game, id: named(game) })),
    series: [
      { id: "1-1", nextGame: { id: "g_000000000002", start: "2026-06-01T23:00:00Z" } },
      { id: "1-2", nextGame: null },
    ],
    behindGames: ["g_000000000003"],
    followedBehindGames: [{ ...createGame("3"), id: "g_000000000003" }],
  });
  assert.equal(SNAPSHOT.games[0].id, "2");
});

test("a season with no series keeps none", () => {
  assert.equal(renameSeasonGames({ ...SNAPSHOT, series: null }, IDS).series, null);
});

test("a game the store has no id for stops the season's naming", () => {
  const ids = new Map(IDS);
  ids.delete("3");
  assert.throws(() => renameSeasonGames(SNAPSHOT, ids), /no id for a game/);
});

test("a read's players and games take the ids the ledger named them by, and one it didn't name stops the read", () => {
  const ids = createStoreIds({
    player: new Map([["1627668", "p_0123456789ab"]]),
    game: new Map([["1022600101", "g_0123456789ab"]]),
  });
  assert.equal(ids.player(1627668), "p_0123456789ab");
  assert.equal(ids.game("1022600101"), "g_0123456789ab");
  assert.throws(() => ids.player("1022600101"), /no id for a player/);
  assert.throws(() => ids.game("1627668"), /no id for a game/);
});

test("a game's facts keep each fact it holds and the season it's read for unless it names its own", () => {
  assert.deepEqual(readGameFacts({ id: "1", isCupFinal: false, round: 2 }, 2026), {
    season: 2026,
    isCupFinal: false,
    round: 2,
  });
  assert.deepEqual(readGameFacts({ id: "1", season: 2025, round: null }, 2026), {
    season: 2025,
  });
  assert.deepEqual(readGameFacts({ id: "1", start: "2026-06-01T23:00:00Z" }, null), {});
});
