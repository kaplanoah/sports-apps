import test from "node:test";
import assert from "node:assert/strict";
import {
  catchFailure,
  noteFailure,
  readJobFeed,
  runWithStatus,
} from "../shared/worker/job-status.js";
import { createFeedKeeper } from "../shared/worker/feed-keeper.js";
import { createDocs, createJobStorage } from "./job-context.js";
import { createClaudeService } from "../services/claude/worker/src/service.js";
import { countClaudeCalls } from "../shared/worker/claude.js";

/**
 * Runs `work` with console.error held, and answers what it logged.
 * @param {test.TestContext} context
 * @param {() => Promise<unknown> | unknown} work
 */
async function listLogged(context, work) {
  const logged = context.mock.method(console, "error", () => {});
  await work();
  return logged.mock.calls.map((call) => call.arguments.join(" "));
}

test("a failure is logged and kept for the run's status, named for what failed", async (context) => {
  /** @type {string[]} */
  const failures = [];

  const logged = await listLogged(context, () =>
    noteFailure(failures, "Reading 2026's stats", new Error("The league is down")),
  );

  assert.deepEqual(failures, ["Reading 2026's stats failed: The league is down"]);
  assert.deepEqual(logged, failures);
});

test("work that fails has its failure noted rather than thrown, and work that doesn't notes nothing", async (context) => {
  /** @type {string[]} */
  const failures = [];
  const done = [];

  await listLogged(context, async () => {
    await catchFailure(failures, "Keeping 2026's players", async () => {
      throw new Error("The store is full");
    });
    await catchFailure(failures, "Filling a past season's players", async () => {
      done.push("filled");
    });
  });

  assert.deepEqual(failures, ["Keeping 2026's players failed: The store is full"]);
  assert.deepEqual(done, ["filled"]);
});

test("a run saves its status with what the job adds, notes a failure it doesn't catch, and keeps the last failure through a run that has none", async (context) => {
  context.mock.method(console, "error", () => {});
  const docs = createDocs();
  const clock = { now: Date.parse("2026-10-06T12:00:00Z") };
  const jobContext = /** @type {any} */ ({
    docs,
    storage: createJobStorage(),
    env: {},
    fetchImpl: async () => new Response("{}"),
    now: () => clock.now,
  });
  const job = {
    statusKey: "games/status",
    describeRun: async () => ({ saved: 1 }),
  };

  await runWithStatus(jobContext, {
    ...job,
    updateStore: async ({ fetchImpl }) => {
      await fetchImpl("https://league.example/feed");
      throw new Error("The store is full");
    },
  });
  const failed = docs.stored.get("games/status");
  assert.deepEqual(failed, {
    ranAt: "2026-10-06T12:00:00.000Z",
    durationMs: 0,
    requests: 1,
    lastFailure: { at: "2026-10-06T12:00:00.000Z", message: "The run failed: The store is full" },
    saved: 1,
  });

  clock.now += 60_000;
  await runWithStatus(jobContext, { ...job, updateStore: async () => {} });
  const after = docs.stored.get("games/status");
  assert.equal(after.ranAt, "2026-10-06T12:01:00.000Z");
  assert.equal(after.requests, 0);
  assert.deepEqual(after.lastFailure, failed.lastFailure);
});

test("a run's requests count each call to the claude service, its config read once, and one with no binding fails the run, saying why", async (context) => {
  context.mock.method(console, "error", () => {});
  const docs = createDocs();
  const now = Date.parse("2026-10-06T12:00:00Z");
  const createJobContext = (claude) =>
    /** @type {any} */ ({
      docs,
      storage: createJobStorage(),
      env: {},
      claude,
      fetchImpl: async () => new Response("{}"),
      now: () => now,
    });
  const job = {
    statusKey: "news/status",
    updateStore: async ({ claude }) => {
      await claude.readConfig();
      await claude.readConfig();
      await claude.requestClaude({ timeoutMs: 1, request: {}, schema: {} });
    },
  };

  const service = createClaudeService({ ANTHROPIC_API_KEY: "key" }, async () =>
    Response.json({ content: [{ type: "text", text: "{}" }], stop_reason: "end_turn" }),
  );
  await runWithStatus(createJobContext(service), job);
  assert.equal(docs.stored.get("news/status").requests, 2);

  for (const unbound of [undefined, countClaudeCalls(undefined, () => {})]) {
    await runWithStatus(createJobContext(unbound), job);
    const missing = docs.stored.get("news/status");
    assert.equal(missing.requests, 0);
    assert.equal(
      missing.lastFailure.message,
      "The run failed: No CLAUDE binding to the claude service",
    );
  }
});

test("a run whose first ask Claude turns the key away for sends no other ask", async () => {
  const docs = createDocs();
  const service = createClaudeService({ ANTHROPIC_API_KEY: "key" }, async () =>
    Response.json({ error: { message: "invalid x-api-key" } }, { status: 401 }),
  );
  const ask = { timeoutMs: 1, request: {}, schema: {} };
  const answers = [];
  await runWithStatus(
    /** @type {any} */ ({
      docs,
      storage: createJobStorage(),
      env: {},
      claude: service,
      fetchImpl: async () => new Response("{}"),
      now: () => 0,
    }),
    {
      statusKey: "news/status",
      updateStore: async ({ claude }) => {
        answers.push(...(await Promise.all([1, 2, 3].map(() => claude.requestClaude(ask)))));
      },
    },
  );
  assert.equal(docs.stored.get("news/status").requests, 1);
  assert.ok(answers.every((answer) => answer.status === 401));
});

test("job feed reads name cold and retained failures once even through outer job catches, and keep why the feed failed by its name", async (context) => {
  for (const warm of [false, true]) {
    /** @type {string[]} */
    const failures = [];
    /** @type {Record<string, string>} */
    const feedFailures = {};
    /** @type {string[]} */
    const reported = [];
    let time = 0;
    let failed = !warm;
    const keeper = createFeedKeeper({
      feeds: { people: { maxAgeMs: 1, changesWithGames: false } },
      now: () => time,
    });
    const read = () =>
      readJobFeed({ failures, feedFailures }, keeper, {
        name: "people",
        key: "/people",
        label: "2026's player facts",
        load: async () => {
          if (failed) throw new Error("unavailable");
          return { people: [] };
        },
        onFailure: (reason) => reported.push(reason),
      });
    if (warm) await read();
    assert.deepEqual(feedFailures, {});
    failed = true;
    time += 2;
    await listLogged(context, () => catchFailure(failures, "Keeping players", read));
    assert.deepEqual(failures, ["Reading 2026's player facts failed: unavailable"]);
    assert.deepEqual(feedFailures, { people: "unavailable" });
    failures.length = 0;
    delete feedFailures.people;
    await listLogged(context, () => catchFailure(failures, "Keeping players", read));
    assert.deepEqual(failures, ["Reading 2026's player facts failed: unavailable"]);
    assert.deepEqual(feedFailures, { people: "unavailable" });
    assert.deepEqual(reported, ["unavailable", "unavailable"]);
  }
});

test("a feed read the keeper fails without reporting is noted and named once", async (context) => {
  /** @type {string[]} */
  const failures = [];
  /** @type {Record<string, string>} */
  const feedFailures = {};
  const keeper = /** @type {any} */ ({
    readFeed: async () => {
      throw new Error("The store is full");
    },
  });

  await listLogged(context, () =>
    catchFailure(failures, "Keeping players", () =>
      readJobFeed({ failures, feedFailures }, keeper, {
        name: "people",
        key: "/people",
        label: "2026's player facts",
        load: async () => ({ people: [] }),
      }),
    ),
  );

  assert.deepEqual(failures, ["Reading 2026's player facts failed: The store is full"]);
  assert.deepEqual(feedFailures, { people: "The store is full" });
});

test("a run hands the store why each feed that failed did, and a run that fails hands it nothing", async (context) => {
  context.mock.method(console, "error", () => {});
  /** @type {Record<string, string>[]} */
  const saved = [];
  const jobContext = /** @type {any} */ ({
    docs: createDocs(),
    storage: createJobStorage(),
    env: {},
    fetchImpl: async () => new Response("{}"),
    now: () => 0,
    saveFeedFailures: async (/** @type {Record<string, string>} */ failures) => {
      saved.push(failures);
    },
  });
  const job = { statusKey: "players/status" };

  await runWithStatus(jobContext, {
    ...job,
    updateStore: async ({ feedFailures }) => {
      feedFailures.roster = "No answer in 8000 ms";
    },
  });
  await runWithStatus(jobContext, { ...job, updateStore: async () => {} });
  await runWithStatus(jobContext, {
    ...job,
    updateStore: async ({ feedFailures }) => {
      feedFailures.roster = "No answer in 8000 ms";
      throw new Error("The store is full");
    },
  });

  assert.deepEqual(saved, [{ roster: "No answer in 8000 ms" }, {}]);
});
