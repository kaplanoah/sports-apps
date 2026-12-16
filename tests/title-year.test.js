import test from "node:test";
import assert from "node:assert/strict";
import { chooseTitleYear } from "../shared/page/title-year.js";

const PLAYED = { hasSeasonStarted: true, isSeasonOver: false };
const OVER = { hasSeasonStarted: true, isSeasonOver: true };
const UNSTARTED = { hasSeasonStarted: false, isSeasonOver: false };

test("a season being played leaves the title without a year", () => {
  assert.equal(chooseTitleYear({ shownYear: 2026, currentYear: 2026, ...PLAYED }), null);
});

test("an earlier season puts its year in the title", () => {
  assert.equal(chooseTitleYear({ shownYear: 2025, currentYear: 2026, ...OVER }), 2025);
});

test("the current season puts its year in the title once its last game is final", () => {
  assert.equal(chooseTitleYear({ shownYear: 2026, currentYear: 2026, ...OVER }), 2026);
});

test("a current season before its first game, its schedule just out, puts its year in the title", () => {
  assert.equal(chooseTitleYear({ shownYear: 2027, currentYear: 2027, ...UNSTARTED }), 2027);
});

test("before the store says which season is current, only a season not being played shows its year", () => {
  assert.equal(chooseTitleYear({ shownYear: 2026, currentYear: null, ...PLAYED }), null);
  assert.equal(chooseTitleYear({ shownYear: 2026, currentYear: null, ...OVER }), 2026);
  assert.equal(chooseTitleYear({ shownYear: 2027, currentYear: null, ...UNSTARTED }), 2027);
});

test("a season yet to load counts as started, so its year doesn't flash in", () => {
  const LOADING = { hasSeasonStarted: null, isSeasonOver: false };
  assert.equal(chooseTitleYear({ shownYear: 2027, currentYear: 2027, ...LOADING }), null);
  assert.equal(chooseTitleYear({ shownYear: 2025, currentYear: 2027, ...LOADING }), 2025);
});
