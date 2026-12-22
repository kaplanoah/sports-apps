import test from "node:test";
import assert from "node:assert/strict";
import { describeOvertimes } from "../worker/src/overtimes.js";
import { describeStoredFinal } from "./player-fixtures.js";

/**
 * A final between the Liberty and the Fever that ended in the period given.
 * @param {string} id
 * @param {number} period
 * @param {{ allStar?: boolean }} [options]
 */
const describeFinal = (id, period, { allStar = false } = {}) =>
  describeStoredFinal({
    id,
    start: "2026-07-01T23:30:00Z",
    away: { team: "NYL", score: 90 },
    home: { team: "IND", score: 88 },
    period,
    allStar,
  });

/** @param {ReturnType<typeof describeFinal>[]} finals */
const readFinals = (finals) => ({
  games: finals.map((final) => final.game),
  boxScores: new Map(finals.map((final) => [final.boxScore.id, final.boxScore])),
});

test("a final went to overtime once its box score's last period is past the fourth, one for each period past it", () => {
  const { games, boxScores } = readFinals([
    describeFinal("1022600101", 4),
    describeFinal("1022600102", 5),
    describeFinal("1022600103", 8),
  ]);
  assert.deepEqual(describeOvertimes(2026, games, boxScores), {
    season: 2026,
    games: { 1022600102: 1, 1022600103: 4 },
  });
});

test("the All-Star Game never counts as an overtime final", () => {
  const { games, boxScores } = readFinals([describeFinal("1022600104", 5, { allStar: true })]);
  assert.deepEqual(describeOvertimes(2026, games, boxScores).games, {});
});

test("a final whose box score the store doesn't keep, or keeps from before it ended, has no overtimes yet", () => {
  const unsaved = describeFinal("1022600105", 5);
  const unfinished = describeFinal("1022600106", 5);
  const boxScores = new Map([[unfinished.boxScore.id, { ...unfinished.boxScore, state: "live" }]]);
  assert.deepEqual(describeOvertimes(2026, [unsaved.game, unfinished.game], boxScores).games, {});
});

test("a box score marked final that isn't a valid one counts no overtimes, as the game logs count it missing", () => {
  const { game, boxScore } = describeFinal("1022600108", 5);
  const broken = { ...boxScore, away: null };
  assert.deepEqual(describeOvertimes(2026, [game], new Map([[boxScore.id, broken]])).games, {});
});

test("a game that isn't final has no overtimes, whatever its box score says", () => {
  const { game, boxScore } = describeFinal("1022600107", 5);
  const games = [{ ...game, state: "live" }];
  assert.deepEqual(describeOvertimes(2026, games, new Map([[boxScore.id, boxScore]])).games, {});
});
