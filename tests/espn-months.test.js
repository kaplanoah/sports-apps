import test from "node:test";
import assert from "node:assert/strict";
import { createMemoryStorage } from "../shared/worker/feed-keeper.js";
import {
  createEspnMonthReader,
  ESPN_MONTH_READ_MS,
  nameEspnMonthKey,
} from "../shared/worker/espn-months.js";

const HOUR_MS = 60 * 60 * 1000;
const MONTH = "202610";
// Half past midnight Eastern on the night after the month's last day.
const NIGHT_AFTER = Date.parse("2026-11-01T04:30:00Z");

/** @param {string} state */
const answerWith = (state) => ({
  events: [{ id: "1", date: "2026-11-01T02:30Z", competitions: [{ status: { type: { state } } }] }],
});

/** @param {{ start: number }} options */
function createMonths({ start }) {
  const clock = { now: start };
  const storage = createMemoryStorage();
  const reads = [];
  /** @type {{ state: string, error?: Error }} */
  const espn = { state: "in" };
  const restart = () =>
    createEspnMonthReader({
      fetchMonth: async (month) => {
        reads.push(month);
        if (espn.error) throw espn.error;
        return answerWith(espn.state);
      },
      now: () => clock.now,
      storage,
    });
  return { clock, storage, reads, espn, restart };
}

/** @param {any} answer */
const readState = (answer) => answer?.events[0].competitions[0].status.type.state;

test("a month read on the night after it ended is read again, since a late game may still be on", async () => {
  const months = createMonths({ start: NIGHT_AFTER });
  const reader = months.restart();
  await reader.readMonths([MONTH]);

  months.espn.state = "post";
  months.clock.now += ESPN_MONTH_READ_MS;
  const { answers } = await reader.readMonths([MONTH]);

  assert.deepEqual(months.reads, [MONTH, MONTH]);
  assert.equal(readState(answers[0]), "post");
});

test("a month read a day after it ended is kept for good, across restarts", async () => {
  const months = createMonths({ start: Date.parse("2026-11-02T17:00:00Z") });
  await months.restart().readMonths([MONTH]);

  months.clock.now += 30 * 24 * HOUR_MS;
  await months.restart().readMonths([MONTH]);
  await months.restart().readMonths([MONTH], true);

  assert.deepEqual(months.reads, [MONTH]);
});

test("a month under way is read again only every few hours, unless asked to verify", async () => {
  const months = createMonths({ start: Date.parse("2026-10-20T16:00:00Z") });
  const reader = months.restart();
  await reader.readMonths([MONTH]);

  months.clock.now += ESPN_MONTH_READ_MS - 1;
  await reader.readMonths([MONTH]);
  assert.deepEqual(months.reads, [MONTH]);

  await reader.readMonths([MONTH], true);
  assert.deepEqual(months.reads, [MONTH, MONTH]);

  months.clock.now += 1;
  await reader.readMonths([MONTH]);
  assert.deepEqual(months.reads, [MONTH, MONTH]);
});

test("a failed read keeps the last answer, says why, and waits as long as an answer does", async () => {
  const months = createMonths({ start: Date.parse("2026-10-20T16:00:00Z") });
  const reader = months.restart();
  await reader.readMonths([MONTH]);

  months.espn.error = new Error("ESPN is down");
  months.clock.now += ESPN_MONTH_READ_MS;
  const failed = await reader.readMonths([MONTH, "202611"]);
  assert.equal(readState(failed.answers[0]), "in");
  assert.equal(failed.answers[1], null);
  assert.match(String(failed.failure), /ESPN is down/);
  assert.equal((await months.storage.get(nameEspnMonthKey(MONTH))).failure, failed.failure);

  delete months.espn.error;
  months.clock.now += ESPN_MONTH_READ_MS - 1;
  const waiting = await months.restart().readMonths([MONTH]);
  assert.equal(months.reads.length, 3);
  assert.match(String(waiting.failure), /ESPN is down/);

  months.clock.now += 1;
  const recovered = await months.restart().readMonths([MONTH]);
  assert.equal(months.reads.length, 4);
  assert.equal(recovered.failure, null);
});
