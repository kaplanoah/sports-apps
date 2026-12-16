import test from "node:test";
import assert from "node:assert/strict";
import { createTeamFinder } from "#shared/team-finder.js";

const TEAMS = { ATL: { id: 10, espnId: 20 }, CHI: { id: 11, espnId: 21 } };

test("a team's code reads by the id a source names it by, given as a number or as text", () => {
  const findByEspnId = createTeamFinder(TEAMS, "espnId");
  assert.equal(findByEspnId(21), "CHI");
  assert.equal(findByEspnId("20"), "ATL");
  assert.equal(createTeamFinder(TEAMS, "id")(10), "ATL");
});

test("an id no team has reads as no team", () => {
  const findByEspnId = createTeamFinder(TEAMS, "espnId");
  assert.equal(findByEspnId(10), null);
  assert.equal(findByEspnId("not an id"), null);
});
