import test from "node:test";
import assert from "node:assert/strict";
import { createDurableObjectContext } from "../../../tests/durable-object-context.js";
import { createLeagueIdentities } from "../../../tests/espn-store.js";
import { ESPN_WNBA } from "./espn-league.js";
import { createSnapshotLoader } from "../worker/src/snapshot.js";
import { createFakeEspn, createMonth } from "./espn-fake.js";

/**
 * The Worker's read, as of each time `clock.now` is set to.
 * @param {ReturnType<typeof createFakeEspn>} espn
 * @param {{ now: number }} clock
 */
function createWorkerLoader(espn, clock) {
  const { storage } = createDurableObjectContext().ctx;
  return createSnapshotLoader({
    fetchImpl: espn.fetchImpl,
    now: () => clock.now,
    storage,
    identityLookup: createLeagueIdentities(ESPN_WNBA, storage),
  });
}

/**
 * Sets a month's one game under way in its fourth quarter, or final.
 * @param {any} month
 * @param {"in" | "post"} state
 */
function setGameState(month, state) {
  const competition = month.events[0].competitions[0];
  competition.status = {
    period: 4,
    displayClock: state === "in" ? "1:12" : "0.0",
    type: {
      state,
      completed: state === "post",
      shortDetail: state === "in" ? "1:12 - 4th" : "Final",
    },
  };
  competition.competitors[0].score = "80";
  competition.competitors[1].score = "78";
}

test("a game seen under way and then final carries when it ended, from ESPN's summary of it", async () => {
  const start = "2027-06-01T23:30Z";
  const espn = createFakeEspn({ months: { 202706: createMonth("401900001", start) } });
  espn.summaries["401900001"] = {
    plays: [
      { type: { text: "End Period" }, wallclock: "2027-06-02T01:20:00Z" },
      { type: { text: "End Game" }, wallclock: "2027-06-02T01:31:07Z" },
    ],
  };
  const clock = { now: Date.parse("2027-06-02T01:25Z") };
  const loader = createWorkerLoader(espn, clock);
  setGameState(espn.months[202706], "in");
  const live = await loader.loadSnapshot(2027);
  assert.deepEqual(
    live.nearestGames.map((/** @type {any} */ game) => [game.state, game.end]),
    [["live", undefined]],
  );

  setGameState(espn.months[202706], "post");
  clock.now = Date.parse("2027-06-02T01:35Z");
  espn.requests.length = 0;
  const final = await loader.loadSnapshot(2027);
  assert.deepEqual(
    final.nearestGames.map((/** @type {any} */ game) => [game.state, game.end]),
    [["final", "2027-06-02T01:31:07Z"]],
  );
  assert.deepEqual(
    espn.requests.filter((request) => !/^(month|day|standings|league-standings) /.test(request)),
    ["summary 401900001"],
  );
});

test("reads moments apart share one trip to ESPN, but one to verify reads afresh", async () => {
  const espn = createFakeEspn();
  const clock = { now: ESPN_WNBA.duringFinals };
  const loader = createWorkerLoader(espn, clock);
  await loader.loadSnapshot(2026);
  const read = espn.requests.length;
  clock.now += 4000;
  await loader.loadSnapshot(2026);
  assert.equal(espn.requests.length, read);
  await loader.loadSnapshot(2026, { verify: true });
  assert.ok(espn.requests.length > read);
  const verified = espn.requests.length;
  clock.now += 2000;
  await loader.loadSnapshot(2026);
  assert.ok(espn.requests.length > verified);
});
