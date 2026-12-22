import test from "node:test";
import assert from "node:assert/strict";
import { findTeamCodeByEspnId, listTeamCodes } from "../page/js/teams.js";

/** @param {number} season @param {number} before */
const listNewTeams = (season, before) =>
  listTeamCodes(season).filter((code) => !listTeamCodes(before).includes(code));

test("each season has the teams that play in it: the Sun through 2026, and the Comets, who the Sun became, from 2027", () => {
  assert.deepEqual(listNewTeams(2025, 2024), ["GSV"]);
  assert.deepEqual(listNewTeams(2026, 2025), ["PDX", "TOR"]);
  assert.deepEqual(listNewTeams(2027, 2026), ["HOU"]);
  assert.deepEqual(listNewTeams(2026, 2027), ["CON"]);
  assert.deepEqual(
    [2024, 2025, 2026, 2027].map((season) => listTeamCodes(season).length),
    [12, 13, 15, 15],
  );
});

test("a team that moved is still found by its ESPN id, beside the one it became", () => {
  assert.deepEqual([findTeamCodeByEspnId("18"), findTeamCodeByEspnId("4")], ["CON", "HOU"]);
});
