import test from "node:test";
import assert from "node:assert/strict";
import { createSeasonParam } from "../shared/worker/seasons.js";

const SEASON_PARAM = createSeasonParam({ firstSeason: 1997 });

const readNamed = (query) => SEASON_PARAM.readNamedSeason(new URLSearchParams(query));

test("a request's season is the one it names, or none when it names none", () => {
  assert.equal(readNamed("season=2024"), 2024);
  assert.equal(readNamed("season=1997"), 1997);
  assert.equal(readNamed("season=2100"), 2100);
  assert.equal(readNamed(""), undefined);
});

test("a season outside the league's years, or not a whole year, isn't one", () => {
  for (const query of ["season=1996", "season=2101", "season=2025.5", "season=next", "season="])
    assert.equal(readNamed(query), null, query);
  assert.equal(SEASON_PARAM.rule, "season must be a whole year between 1997 and 2100");
});
