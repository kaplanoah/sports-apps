import test from "node:test";
import assert from "node:assert/strict";
import { listTimedReminderGames } from "../shared/page/reminder-games.js";

const readTeams = (game) => ({ away: game.away, home: game.home });
const game = { id: "g1", start: "2026-10-02T23:00:00Z", away: "Liberty", home: "Lynx" };
const guard = {
  internalId: "g1",
  league: "wnba",
  type: "game",
  vendor: "wnba",
  vendorId: "1022500001",
  associationToken: "t1",
};

test("a reminder game carries its source's identity guards, whatever the league", () => {
  const [reminder] = listTimedReminderGames(
    [{ ...game, identityGuards: [guard] }],
    2026,
    readTeams,
  );
  assert.deepEqual(reminder.identityGuards, [guard]);
});

test("a reminder game keeps an invalid guard, so the store's claim refuses it", () => {
  const [reminder] = listTimedReminderGames([{ ...game, identityGuards: [] }], 2026, readTeams);
  assert.deepEqual(reminder.identityGuards, []);
});

test("a reminder game from an unguarded source has no guards", () => {
  const [reminder] = listTimedReminderGames([game], 2026, readTeams);
  assert.equal(Object.hasOwn(reminder, "identityGuards"), false);
});
