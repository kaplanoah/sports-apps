import { test } from "node:test";
import assert from "node:assert/strict";
import { createSeasonCatchUp } from "../shared/page/season-catch-up.js";

// A store whose hand-over waits until the test finishes it, as the real one holds callbacks while
// it catches up.
function startStore() {
  const steps = [];
  const held = [];
  const store = {
    catchUp: (awayMs) => steps.push(`catch up ${awayMs}`),
    afterHandOver: (callback) => held.push(callback),
  };
  const finishHandOver = () => Promise.all(held.splice(0).map((callback) => callback()));
  return { steps, store, finishHandOver };
}

function startCatchUp({ hasProblem = false, isRedrawHeld = undefined } = {}) {
  const { steps, store, finishHandOver } = startStore();
  const loads = [];
  const catchUp = createSeasonCatchUp({
    readStore: () => store,
    hasProblem: () => hasProblem,
    loadSeason: () =>
      new Promise((resolve) => {
        steps.push("load season");
        loads.push(resolve);
      }),
    showNewData: () => steps.push("redraw"),
    isRedrawHeld,
  });
  return { steps, loads, catchUp, finishHandOver };
}

test("a catch-up asks the store to catch up, and redraws only once its hand-over is in", async () => {
  const { steps, catchUp, finishHandOver } = startCatchUp();
  catchUp(90_000);
  assert.deepEqual(steps, ["catch up 90000"]);
  await finishHandOver();
  assert.deepEqual(steps, ["catch up 90000", "redraw"]);
});

test("a page whose load failed loads its season after the hand-over, then redraws once", async () => {
  const { steps, loads, catchUp, finishHandOver } = startCatchUp({ hasProblem: true });
  catchUp(0);
  assert.deepEqual(steps, ["catch up 0"]);
  const handedOver = finishHandOver();
  assert.deepEqual(steps, ["catch up 0", "load season"]);
  loads[0]();
  await handedOver;
  assert.deepEqual(steps, ["catch up 0", "load season", "redraw"]);
});

test("a redraw held back, as by a ranking being dragged, is skipped, and a free one draws", async () => {
  let isHeld = true;
  const { steps, catchUp, finishHandOver } = startCatchUp({ isRedrawHeld: () => isHeld });
  catchUp(0);
  await finishHandOver();
  assert.deepEqual(steps, ["catch up 0"]);
  isHeld = false;
  catchUp(0);
  await finishHandOver();
  assert.deepEqual(steps, ["catch up 0", "catch up 0", "redraw"]);
});

test("a held redraw doesn't stop a failed page from loading its season again", async () => {
  const { steps, loads, catchUp, finishHandOver } = startCatchUp({
    hasProblem: true,
    isRedrawHeld: () => true,
  });
  catchUp(0);
  const handedOver = finishHandOver();
  loads[0]();
  await handedOver;
  assert.deepEqual(steps, ["catch up 0", "load season", "redraw"]);
});

test("the redraw's own result goes back to the store, which holds its word until that settles", async () => {
  const { store, finishHandOver } = startStore();
  const drawn = Promise.resolve("drawn");
  const catchUp = createSeasonCatchUp({
    readStore: () => store,
    hasProblem: () => false,
    loadSeason: async () => {},
    showNewData: () => drawn,
  });
  catchUp(0);
  assert.deepEqual(await finishHandOver(), ["drawn"]);
});
