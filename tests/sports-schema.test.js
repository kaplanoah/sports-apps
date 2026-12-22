import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  BasketballBoxScore,
  BasketballGame,
  BasketballPlayerNumbers,
  BasketballRosterFacts,
  BaseballGame,
  validateSportsData,
} from "../shared/worker/sports-schema.js";

test("sports validation works when the runtime forbids code generation", () => {
  const result = spawnSync(
    process.execPath,
    [
      "--disallow-code-generation-from-strings",
      "--input-type=module",
      "-e",
      `import { z } from 'zod';
     import { BaseballGame } from './shared/worker/sports-schema.js';
     if (z.config().jitless !== true) process.exit(2);
     BaseballGame.parse({ id: 'game', state: 'pre', start: null, away: null, home: null });`,
    ],
    { encoding: "utf8" },
  );
  assert.equal(result.status, 0, result.stderr);
});

test("schemas reject malformed game state and scores without logging the payload", () => {
  const baseball = {
    id: "game",
    state: "live",
    start: null,
    away: "NYM",
    home: "ATL",
    score: [1, 2],
  };
  assert.equal(validateSportsData(BaseballGame, baseball), baseball);
  for (const invalid of [
    { ...baseball, score: [1, "private-payload"] },
    { ...baseball, state: "unexpected" },
  ]) {
    assert.throws(
      () => validateSportsData(BaseballGame, invalid),
      (error) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /Invalid sports data at (score.1|state):/);
        assert.doesNotMatch(error.message, /private-payload|unexpected/);
        return true;
      },
    );
  }
  const basketball = {
    id: "game",
    round: null,
    series: null,
    number: null,
    start: null,
    state: "live",
    status: "",
    isTimeSet: true,
    period: 1,
    clock: "1:00",
    isIfNeeded: false,
    away: { team: "ATL", seed: null, score: 1 },
    home: { team: "NYL", seed: null, score: 2 },
  };
  assert.equal(validateSportsData(BasketballGame, basketball), basketball);
  assert.throws(
    () =>
      validateSportsData(BasketballGame, {
        ...basketball,
        away: { ...basketball.away, score: "1" },
      }),
    /Invalid sports data at away.score/,
  );
});

test("a player's roster facts and numbers name players and games only by the league's ids or minted ones of their type", () => {
  const facts = {
    id: "1627668",
    number: "30",
    position: "F",
    height: "6-4",
    age: 32,
    college: null,
    country: null,
    debut: 2016,
    out: null,
  };
  const numbers = { name: null, totals: null, lastGame: null, playoffPoints: {} };
  for (const id of ["1627668", "p_0123456789ab"])
    assert.ok(validateSportsData(BasketballRosterFacts, { ...facts, id }));
  for (const id of ["1022600101", "g_0123456789ab"])
    assert.ok(
      validateSportsData(BasketballPlayerNumbers, { ...numbers, playoffPoints: { [id]: 20 } }),
    );
  for (const id of ["g_0123456789ab", "p_0123", "Stewart"])
    assert.throws(
      () => validateSportsData(BasketballRosterFacts, { ...facts, id }),
      /Invalid sports data/,
    );
  for (const id of ["p_0123456789ab", "game"])
    assert.throws(
      () =>
        validateSportsData(BasketballPlayerNumbers, { ...numbers, playoffPoints: { [id]: 20 } }),
      /Invalid sports data/,
    );
});

const BOX_SCORE_SIDE = {
  team: "NYL",
  score: 0,
  periods: [],
  timeouts: null,
  isInBonus: false,
  stats: {
    fieldGoals: [0, 0],
    threePointers: [0, 0],
    freeThrows: [0, 0],
    rebounds: 0,
    assists: 0,
    turnovers: 0,
    paintPoints: 0,
    benchPoints: 0,
    biggestLead: 0,
  },
  players: [],
};

/** @param {object} side */
const describeFinal = (side) => ({
  id: "1022600101",
  state: "final",
  period: null,
  leadChanges: null,
  timesTied: null,
  away: side,
  home: side,
});

test("a box score the store kept from before it read the bonus still reads", () => {
  const { isInBonus, ...kept } = BOX_SCORE_SIDE;
  assert.ok(validateSportsData(BasketballBoxScore, describeFinal(kept)));
  assert.throws(
    () => validateSportsData(BasketballBoxScore, describeFinal({ ...kept, isInBonus: "DOUBLE" })),
    /Invalid sports data/,
  );
});

test("a box score names its game and players only by the league's ids or minted ones of their type", () => {
  const side = BOX_SCORE_SIDE;
  const player = {
    firstName: "Breanna",
    lastName: "Stewart",
    minutes: 0,
    points: 0,
    rebounds: 0,
    assists: 0,
    fouls: 0,
  };
  /** @param {string} id @param {string | null} playerId */
  const describeBoxScore = (id, playerId) => ({
    id,
    state: "final",
    period: null,
    leadChanges: null,
    timesTied: null,
    away: { ...side, players: [{ ...player, id: playerId }] },
    home: side,
  });
  for (const id of ["1022600101", "g_0123456789ab"])
    assert.ok(validateSportsData(BasketballBoxScore, describeBoxScore(id, null)));
  for (const playerId of ["1627668", "p_0123456789ab"])
    assert.ok(validateSportsData(BasketballBoxScore, describeBoxScore("1022600101", playerId)));
  for (const id of ["p_0123456789ab", "game"])
    assert.throws(
      () => validateSportsData(BasketballBoxScore, describeBoxScore(id, null)),
      /Invalid sports data/,
    );
  for (const playerId of ["g_0123456789ab", "Stewart"])
    assert.throws(
      () => validateSportsData(BasketballBoxScore, describeBoxScore("1022600101", playerId)),
      /Invalid sports data/,
    );
});
