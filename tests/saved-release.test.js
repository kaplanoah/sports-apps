import test from "node:test";
import assert from "node:assert/strict";
import { isSavedByRelease } from "../shared/worker/saved-release.js";

test("state is saved by the release that named itself in it", () => {
  assert.equal(isSavedByRelease({ release: "abc1234" }, "abc1234"), true);
  assert.equal(isSavedByRelease({ release: "abc1234" }, "def5678"), false);
});

test("state saved before saves named their release is a null release's", () => {
  assert.equal(isSavedByRelease({}, null), true);
  assert.equal(isSavedByRelease({}, "abc1234"), false);
  assert.equal(isSavedByRelease({ release: null }, "abc1234"), false);
});
