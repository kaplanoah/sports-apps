import test from "node:test";
import assert from "node:assert/strict";
import { nameSeries, readPlayoffRules } from "../shared/page/playoff-rounds.js";

const ROUNDS = {
  1: { name: "First Round", shortName: "1st Rd", bestOf: 3 },
  2: { name: "Semifinals", shortName: "Semis", bestOf: 5 },
  3: { name: "Finals", shortName: "Finals", bestOf: 7 },
};
const { countWinsNeeded, readSeriesFacts } = readPlayoffRules(ROUNDS);

test("a series takes more than half the games of its round's best-of", () => {
  assert.deepEqual([1, 2, 3].map(countWinsNeeded), [2, 3, 4]);
});

test("a series' id names its round, which its rules read back", () => {
  assert.equal(nameSeries(2, 1), "2-1");
  assert.deepEqual(readSeriesFacts(nameSeries(3, 1)), { round: 3 });
});

test("an id that names no series of the league's rounds reads no round", () => {
  for (const id of ["4-1", "2-10", "2", "2-1-1", "play-in"])
    assert.deepEqual(readSeriesFacts(id), {}, id);
});
