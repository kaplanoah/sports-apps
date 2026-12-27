import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  ISSUE_TITLE,
  COLLECTION_TIMEOUT_MS,
  PUBLICATION_TIMEOUT_MS,
  ROUTINE_TIMEOUT_MS,
  addToTable,
  collectFailedTests,
  describeCollection,
  downloadRun,
  listFailedTests,
  listUncountedArtifacts,
  mergeTestRuns,
  postReport,
  readCounted,
  readLedger,
  readRunFailures,
  readSweep,
  readTable,
  renderTable,
  runCommand,
} from "../worker/report-flaky-tests.mjs";
import { readRepoFile } from "./repo-files.js";
import { normalizeSpaces } from "./text.js";

const REPOSITORY = "owner/sports-apps";
const RUN_URL = "https://github.com/owner/sports-apps/actions/runs/1";
const COLOR_RED = `${String.fromCharCode(27)}[31m`;
const COLOR_END = `${String.fromCharCode(27)}[39m`;

/**
 * A test's results in a Playwright JSON report, one for each run.
 * @param {string} projectName
 * @param {{ status: string, message?: string }[]} results
 */
const reportTest = (projectName, results) => ({
  projectName,
  results: results.map(({ status, message }) => ({
    status,
    ...(message ? { error: { message } } : {}),
  })),
});

// Shaped as Playwright's JSON reporter writes a run of a test file three times over: each run is a
// test of its own under the spec.
const nightReport = {
  suites: [
    {
      title: "at-rest.spec.mjs",
      specs: [
        {
          title: "a tab tap leaves the page at rest",
          file: "at-rest.spec.mjs",
          line: 16,
          tests: [
            reportTest("wnba-webkit", [{ status: "passed" }]),
            reportTest("wnba-webkit", [
              {
                status: "failed",
                message: `${COLOR_RED}Error: The page kept animating: opacity on span.stamp${COLOR_END}\nmore`,
              },
            ]),
            reportTest("wnba-webkit", [{ status: "passed" }]),
          ],
        },
      ],
      suites: [
        {
          title: "on a phone",
          specs: [
            {
              title: "a reload shows today after two minutes away",
              file: "last-drawn.spec.mjs",
              line: 58,
              tests: [
                reportTest("wnba", [{ status: "timedOut", message: "Test timeout exceeded." }]),
                reportTest("wnba", [{ status: "failed", message: "toBeInViewport() failed" }]),
                reportTest("wnba", [{ status: "passed" }]),
              ],
            },
            {
              title: "a passing test",
              file: "last-drawn.spec.mjs",
              line: 99,
              tests: [reportTest("wnba", [{ status: "passed" }])],
            },
          ],
        },
      ],
    },
  ],
};

test("each test that failed in any run is named once, by its project, file, and describe blocks, the most failed first", () => {
  assert.deepEqual(listFailedTests([nightReport]), [
    {
      name: "[wnba] last-drawn.spec.mjs:58 > on a phone > a reload shows today after two minutes away",
      runs: 3,
      failures: 2,
      message: "Test timeout exceeded.",
    },
    {
      name: "[wnba-webkit] at-rest.spec.mjs:16 > a tab tap leaves the page at rest",
      runs: 3,
      failures: 1,
      message: "Error: The page kept animating: opacity on span.stamp",
    },
  ]);
});

test("a test's runs add up across the reports of each shard", () => {
  const [failed] = listFailedTests([nightReport, nightReport]);

  assert.equal(failed.runs, 6);
  assert.equal(failed.failures, 4);
});

test("a night where every test passed names none", () => {
  const passed = structuredClone(nightReport);
  passed.suites[0].specs[0].tests.splice(1, 1);
  passed.suites[0].suites[0].specs[0].tests.splice(0, 2);

  assert.deepEqual(listFailedTests([passed]), []);
});

// Shaped as a pull request's run, where a failed test runs once more.
const retryPassedSpec = {
  title: "a test its retry passed",
  file: "resume.spec.mjs",
  line: 160,
  tests: [
    reportTest("wnba", [{ status: "failed", message: "Expected: null" }, { status: "passed" }]),
  ],
};
const failedBothTriesSpec = {
  title: "a test that failed both tries",
  file: "resume.spec.mjs",
  line: 200,
  tests: [
    reportTest("wnba", [
      { status: "failed", message: "Broken" },
      { status: "failed", message: "Broken" },
    ]),
  ],
};
/** @param {any[]} specs */
const retriedReport = (specs) => ({ suites: [{ title: "resume.spec.mjs", specs }] });

test("a retried run names each test its retry passed", () => {
  assert.deepEqual(listFailedTests([retriedReport([retryPassedSpec])], { isRetried: true }), [
    {
      name: "[wnba] resume.spec.mjs:160 > a test its retry passed",
      runs: 2,
      failures: 1,
      message: "Expected: null",
    },
  ]);
});

test("a retried run where a test failed both tries names none, since its change likely broke the tests a retry passed too", () => {
  const sameReport = retriedReport([retryPassedSpec, failedBothTriesSpec]);
  assert.deepEqual(listFailedTests([sameReport], { isRetried: true }), []);
  const otherShards = [retriedReport([retryPassedSpec]), retriedReport([failedBothTriesSpec])];
  assert.deepEqual(listFailedTests(otherShards, { isRetried: true }), []);
});

const AT_REST = "[wnba-webkit] at-rest.spec.mjs:16 > a tab tap leaves the page at rest";
const LAST_DRAWN =
  "[wnba] last-drawn.spec.mjs:58 > on a phone > a reload shows today after two minutes away";

/** @param {Partial<import("../worker/report-flaky-tests.mjs").TableRow> & { name: string }} row */
const tableRow = (row) => ({
  runs: 3,
  failures: 1,
  message: "Error",
  firstSeen: "2026-10-01",
  lastSeen: "2026-10-01",
  lastRun: RUN_URL,
  ...row,
});

test("a test already in the table adds its runs and failures, keeps when it was first seen, and takes the run's day and error", () => {
  const table = [tableRow({ name: AT_REST, message: "Older error" })];

  const [row] = addToTable(table, listFailedTests([nightReport]).slice(1), {
    day: "2026-10-05",
    runUrl: "https://example.com/run/2",
  });

  assert.deepEqual(row, {
    name: AT_REST,
    runs: 6,
    failures: 2,
    message: "Error: The page kept animating: opacity on span.stamp",
    firstSeen: "2026-10-01",
    lastSeen: "2026-10-05",
    lastRun: "https://example.com/run/2",
  });
});

test("a row stays for a week from its test's last failure, then leaves the table", () => {
  const table = [
    tableRow({ name: "kept", lastSeen: "2026-10-04" }),
    tableRow({ name: "gone", lastSeen: "2026-10-03" }),
  ];

  const kept = addToTable(table, [], { day: "2026-10-10", runUrl: RUN_URL });

  assert.deepEqual(
    kept.map((row) => row.name),
    ["kept"],
  );
});

test("the table and the artifacts it counted read back from the issue's body as written, even an error that would close the comment", () => {
  const table = [tableRow({ name: AT_REST, message: "Expected <!-- x --> | `y`" })];

  const counted = [{ id: 11, at: "2026-10-01T12:00:00Z" }];

  const body = renderTable(table, counted);

  assert.deepEqual(readTable(body), table);
  assert.deepEqual(readCounted(body), counted);
  assert.match(body, /\| `\[wnba-webkit\] at-rest\.spec\.mjs:16 > a tab tap/);
  assert.match(body, /\| 1 of 3 runs \| 2026-10-01 \| \[2026-10-01\]\(https:/);
  assert.equal(body.match(/-->/g)?.length, 2);
});

test("an issue's body without a table reads as an empty table", () => {
  assert.deepEqual(readTable(null), []);
  assert.deepEqual(readTable("Opened by hand"), []);
});

/**
 * GitHub's issues, open unless their state says otherwise, filtered by state and page, keeping reads and writes.
 * @param {{ number: number, title: string, body?: string, state?: string, pull_request?: object, created_at?: string, updated_at?: string }[]} issues
 */
function createFakeGitHub(issues) {
  /** @type {string[]} */
  const reads = [];
  /** @type {{ method: string, path: string, body: any, headers: any }[]} */
  const written = [];
  /** @type {typeof fetch} */
  const fetchImpl = async (url, init) => {
    const { pathname, searchParams } = new URL(String(url));
    const method = init?.method ?? "GET";
    if (method === "GET") {
      reads.push(String(url));
      const state = searchParams.get("state") ?? "open";
      const filtered = issues.filter(
        (issue) => state === "all" || (issue.state ?? "open") === state,
      );
      const sort = searchParams.get("sort");
      if (sort === "created" || sort === "updated") {
        const key = sort === "created" ? "created_at" : "updated_at";
        const direction = searchParams.get("direction") === "asc" ? 1 : -1;
        filtered.sort(
          (left, right) =>
            direction * ((Date.parse(left[key] ?? "") || 0) - (Date.parse(right[key] ?? "") || 0)),
        );
      }
      const size = Number(searchParams.get("per_page") ?? 100);
      const page = Number(searchParams.get("page") ?? 1);
      return Response.json(filtered.slice((page - 1) * size, page * size));
    }
    written.push({
      method,
      path: pathname,
      body: JSON.parse(String(init?.body)),
      headers: init?.headers,
    });
    return Response.json({ number: 7 });
  };
  return { fetchImpl, written, reads };
}

const ROUTINE_URL = "https://api.anthropic.com/v1/claude_code/routines/trig_example/fire";
const WITH_ROUTINE = {
  GH_TOKEN: "token",
  FLAKY_ROUTINE_URL: ROUTINE_URL,
  FLAKY_ROUTINE_TOKEN: "routine-token",
};

/**
 * @param {ReturnType<typeof createFakeGitHub>} github
 * @param {import("../worker/report-flaky-tests.mjs").TestRuns[]} failed
 * @param {NodeJS.ProcessEnv} [env]
 */
const post = (github, failed, env = { GH_TOKEN: "token" }) =>
  postReport({
    repository: REPOSITORY,
    failed,
    runUrl: RUN_URL,
    now: new Date("2026-10-10T07:40:00Z"),
    fetchImpl: github.fetchImpl,
    env,
  });

test("a run with failures opens the issue, with its table, when none is open", async () => {
  const github = createFakeGitHub([{ number: 3, title: "Something else" }]);

  await post(github, listFailedTests([nightReport]));

  assert.equal(github.written.length, 1);
  const [opened] = github.written;
  assert.equal(opened.path, `/repos/${REPOSITORY}/issues`);
  assert.equal(opened.body.title, ISSUE_TITLE);
  assert.deepEqual(
    readTable(opened.body.body).map((row) => [row.name, row.lastSeen]),
    [
      [LAST_DRAWN, "2026-10-10"],
      [AT_REST, "2026-10-10"],
    ],
  );
});

test("a run with no failures writes nothing when no issue is open", async () => {
  const github = createFakeGitHub([]);

  await post(github, []);

  assert.deepEqual(github.written, []);
});

test("a run updates the open issue's table, rather than opening another, and comments only on the tests new to it", async () => {
  const body = renderTable([tableRow({ name: AT_REST, lastSeen: "2026-10-09" })]);
  const github = createFakeGitHub([
    { number: 4, title: ISSUE_TITLE, pull_request: {} },
    { number: 5, title: ISSUE_TITLE, body },
  ]);

  await post(github, listFailedTests([nightReport]));

  const [update, comment] = github.written;
  assert.equal(github.written.length, 2);
  assert.equal(update.method, "PATCH");
  assert.equal(update.path, `/repos/${REPOSITORY}/issues/5`);
  assert.deepEqual(
    readTable(update.body.body).map((row) => [row.name, row.failures]),
    [
      [AT_REST, 2],
      [LAST_DRAWN, 2],
    ],
  );
  assert.equal(comment.path, `/repos/${REPOSITORY}/issues/5/comments`);
  assert.match(comment.body.body, /Found a test new to the table:/);
  assert.match(comment.body.body, /last-drawn\.spec\.mjs:58/);
  assert.doesNotMatch(comment.body.body, /at-rest/);
});

test("a run whose failures are all in the table updates it without a comment", async () => {
  const body = renderTable([tableRow({ name: AT_REST }), tableRow({ name: LAST_DRAWN })]);
  const github = createFakeGitHub([{ number: 5, title: ISSUE_TITLE, body }]);

  await post(github, listFailedTests([nightReport]));

  assert.deepEqual(
    github.written.map(({ method, path }) => [method, path]),
    [["PATCH", `/repos/${REPOSITORY}/issues/5`]],
  );
});

test("a run that leaves the table empty closes the issue as completed", async () => {
  const body = renderTable([tableRow({ name: AT_REST, lastSeen: "2026-10-03" })]);
  const github = createFakeGitHub([{ number: 5, title: ISSUE_TITLE, body }]);

  await post(github, []);

  assert.equal(github.written.length, 1);
  assert.equal(github.written[0].body.state, "closed");
  assert.equal(github.written[0].body.state_reason, "completed");
});

test("a run with no failures keeps the issue open while a row is under a week old", async () => {
  const body = renderTable([tableRow({ name: AT_REST, lastSeen: "2026-10-04" })]);
  const github = createFakeGitHub([{ number: 5, title: ISSUE_TITLE, body }]);

  await post(github, []);

  assert.equal(github.written.length, 1);
  assert.equal(github.written[0].body.state, undefined);
});

test("lists of test runs add up each test's runs and failures, a test that never failed too, the most failed first", () => {
  const passing = {
    name: "[wnba] page.spec.mjs:90 > a test that passed",
    runs: 4,
    failures: 0,
    message: "",
  };
  const once = { name: AT_REST, runs: 10, failures: 1, message: "Error: first" };
  const again = { name: AT_REST, runs: 3, failures: 2, message: "Error: second" };
  const other = { name: LAST_DRAWN, runs: 10, failures: 2, message: "" };
  assert.deepEqual(
    mergeTestRuns([
      [once, other, passing],
      [again, passing],
    ]),
    [
      { name: AT_REST, runs: 13, failures: 3, message: "Error: first" },
      other,
      { ...passing, runs: 8 },
    ],
  );
});

test("a test new to the table starts the fix routine through its API trigger, naming the test", async () => {
  const body = renderTable([tableRow({ name: AT_REST })]);
  const github = createFakeGitHub([{ number: 5, title: ISSUE_TITLE, body }]);

  await post(github, listFailedTests([nightReport]), WITH_ROUTINE);

  const fired = github.written.filter(({ path }) => path.endsWith("/fire"));
  assert.equal(fired.length, 1);
  assert.equal(fired[0].path, new URL(ROUTINE_URL).pathname);
  assert.equal(fired[0].headers.authorization, "Bearer routine-token");
  assert.equal(fired[0].headers["anthropic-version"], "2023-06-01");
  assert.match(fired[0].body.text, /last-drawn\.spec\.mjs:58/);
  assert.doesNotMatch(fired[0].body.text, /at-rest/);
});

test("the first flaky test, which opens the issue, starts the fix routine too", async () => {
  const github = createFakeGitHub([]);

  await post(github, listFailedTests([nightReport]), WITH_ROUTINE);

  assert.equal(github.written.filter(({ path }) => path.endsWith("/fire")).length, 1);
});

test("a run with no test new to the table starts no routine", async () => {
  const body = renderTable([tableRow({ name: AT_REST }), tableRow({ name: LAST_DRAWN })]);
  const github = createFakeGitHub([{ number: 5, title: ISSUE_TITLE, body }]);

  await post(github, listFailedTests([nightReport]), WITH_ROUTINE);

  assert.equal(github.written.filter(({ path }) => path.endsWith("/fire")).length, 0);
});

test("a fix routine that doesn't answer leaves the report done, and says so", async () => {
  const body = renderTable([tableRow({ name: AT_REST })]);
  const github = createFakeGitHub([{ number: 5, title: ISSUE_TITLE, body }]);
  /** @type {typeof fetch} */
  const fetchImpl = async (url, init) => {
    if (String(url) === ROUTINE_URL) throw new Error("The operation was aborted due to timeout");
    return github.fetchImpl(url, init);
  };

  const logged = await postReport({
    repository: REPOSITORY,
    failed: listFailedTests([nightReport]),
    runUrl: RUN_URL,
    now: new Date("2026-10-10T07:40:00Z"),
    fetchImpl,
    env: WITH_ROUTINE,
  });

  assert.match(logged, /Updated #5: .*The fix routine didn't answer: The operation was aborted/);
  assert.deepEqual(
    github.written.map(({ method, path }) => [method, path]),
    [
      ["PATCH", `/repos/${REPOSITORY}/issues/5`],
      ["POST", `/repos/${REPOSITORY}/issues/5/comments`],
    ],
  );
});

test("without the routine's trigger set, a new test starts no routine", async () => {
  const github = createFakeGitHub([]);

  assert.match(await post(github, listFailedTests([nightReport])), /No fix routine is set up/);
  assert.equal(github.written.filter(({ path }) => path.endsWith("/fire")).length, 0);
});

const REPOSITORY_ID = 41;

/** A CI run's address, apart from the nightly run's. @param {number} id */
const nameRunUrl = (id) => `https://github.com/${REPOSITORY}/actions/runs/${1000 + id}`;

/**
 * @typedef {object} FakeCiRun
 * @property {number} id
 * @property {string} updated_at when it ended, or last changed while it's going
 * @property {string[]} tries when each of its tries began, its first first
 * @property {string} [status]
 * @property {number} [head_repository_id]
 */

/** @typedef {{ id: number, name: string, created_at: string, run: number }} FakeArtifact */

/**
 * GitHub's API as the nightly report reads it: the repository's artifacts, in the order given, a
 * page at a time, and the CI runs that made them, with each of their tries.
 * @param {{ ciRuns: FakeCiRun[], artifacts: FakeArtifact[] }} state
 */
function createFakeRunsApi(state) {
  /** @type {string[]} */
  const asked = [];
  /** @param {string} id */
  const findRun = (id) => {
    const run = state.ciRuns.find((ciRun) => String(ciRun.id) === id);
    if (!run) throw new Error(`no run ${id}`);
    return run;
  };
  /** @param {FakeArtifact} artifact */
  const showArtifact = ({ run, ...artifact }) => ({
    ...artifact,
    expired: false,
    workflow_run: {
      id: run,
      repository_id: REPOSITORY_ID,
      head_repository_id: findRun(String(run)).head_repository_id ?? REPOSITORY_ID,
    },
  });
  /** @param {string} path */
  const github = async (path) => {
    asked.push(path);
    const page = path.match(/^\/actions\/artifacts\?per_page=(\d+)&page=(\d+)$/);
    if (page) {
      const [size, number] = [Number(page[1]), Number(page[2])];
      const shown = state.artifacts.slice((number - 1) * size, number * size);
      return { artifacts: shown.map(showArtifact) };
    }
    const attempt = path.match(/^\/actions\/runs\/(\d+)\/attempts\/(\d+)$/);
    if (attempt) return { run_started_at: findRun(attempt[1]).tries[Number(attempt[2]) - 1] };
    const run = path.match(/^\/actions\/runs\/(\d+)$/);
    if (run) {
      const { id, status = "completed", updated_at: updatedAt, tries } = findRun(run[1]);
      return {
        id,
        status,
        html_url: nameRunUrl(id),
        updated_at: updatedAt,
        run_attempt: tries.length,
        run_started_at: tries.at(-1),
      };
    }
    throw new Error(`unexpected ${path}`);
  };
  return { github: /** @type {any} */ (github), asked };
}

const TONIGHT = new Date("2026-10-10T07:40:00Z");

/**
 * @param {FakeArtifact[]} artifacts
 * @param {import("../worker/report-flaky-tests.mjs").CountedArtifact[]} [counted]
 */
const listUncountedIds = async (artifacts, counted = []) => {
  const { github } = createFakeRunsApi({
    ciRuns: [
      { id: 1, updated_at: "2026-10-09T12:00:00Z", tries: ["2026-10-09T11:00:00Z"] },
      {
        id: 3,
        updated_at: "2026-10-09T14:00:00Z",
        tries: ["2026-10-09T13:00:00Z"],
        head_repository_id: 99,
      },
    ],
    artifacts,
  });
  const found = await listUncountedArtifacts(github, { counted, now: TONIGHT });
  return found.map(({ id }) => id);
};

test("a night takes each report and burn-in list this repository's CI runs made in the table's week that it hasn't counted", async () => {
  const ids = await listUncountedIds(
    [
      { id: 11, name: "browser-report-3", created_at: "2026-10-09T12:00:00Z", run: 1 },
      { id: 12, name: "burn-in-flaky-2", created_at: "2026-10-04T00:00:00Z", run: 1 },
      { id: 13, name: "ci-passed-abc", created_at: "2026-10-09T12:00:00Z", run: 1 },
      { id: 14, name: "browser-report-1", created_at: "2026-10-09T12:00:00Z", run: 3 },
      { id: 15, name: "browser-report-1", created_at: "2026-10-03T23:59:59Z", run: 1 },
      { id: 16, name: "browser-report-webkit", created_at: "2026-10-09T12:00:00Z", run: 1 },
    ],
    [{ id: 16, at: "2026-10-09T12:00:00Z" }],
  );
  assert.deepEqual(ids, [11, 12]);
});

test("a night reads every page of the repository's artifacts, whatever their order, and takes each once", async () => {
  const artifacts = Array.from({ length: 400 }, (_, index) => ({
    id: index,
    name: "browser-report-1",
    created_at: new Date(TONIGHT.getTime() - (399 - index) * 3600000).toISOString(),
    run: 1,
  }));
  // As one made while the pages are read pushes the one before it onto the next page too.
  artifacts.splice(300, 0, artifacts[299]);
  const { github, asked } = createFakeRunsApi({
    ciRuns: [{ id: 1, updated_at: "2026-10-09T12:00:00Z", tries: ["2026-10-09T11:00:00Z"] }],
    artifacts,
  });

  const found = await listUncountedArtifacts(github, { counted: [], now: TONIGHT });

  assert.equal(found.length, 152);
  assert.equal(new Set(found.map(({ id }) => id)).size, 152);
  assert.deepEqual(
    asked,
    [1, 2, 3, 4, 5].map((page) => `/actions/artifacts?per_page=100&page=${page}`),
  );
});

/**
 * A folder of a CI run's artifacts, each in a folder of its own, as GitHub's CLI downloads them.
 * @param {Record<string, unknown>} files by path inside the folder
 */
function writeRunFolder(files) {
  const directory = mkdtempSync(join(tmpdir(), "flaky-run-"));
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(directory, path)), { recursive: true });
    writeFileSync(join(directory, path), JSON.stringify(content));
  }
  return directory;
}

const BURN_IN_FLAKY = {
  name: "[wnba] page.spec.mjs:40 > a test the pull request didn't write",
  runs: 10,
  failures: 2,
  message: "Timed out",
};
const RETRY_PASSED = "[wnba] resume.spec.mjs:160 > a test its retry passed";
const CI_RUN = { url: nameRunUrl(1), at: "2026-10-09T12:00:00Z" };

test("a run's tests are those its retry passed and those burn-in named, each found in that run, unless a test failed every try", () => {
  const directory = writeRunFolder({
    "browser-report-3/test-results/report.json": retriedReport([retryPassedSpec]),
    "burn-in-flaky-2/burn-in-flaky.json": [BURN_IN_FLAKY],
  });
  const failed = readRunFailures(directory, CI_RUN);
  assert.deepEqual(
    failed.map(({ name }) => name).toSorted(),
    [BURN_IN_FLAKY.name, RETRY_PASSED].toSorted(),
  );
  assert.ok(failed.every(({ foundIn }) => foundIn === CI_RUN));
  const broken = writeRunFolder({
    "browser-report-1/test-results/report.json": retriedReport([retryPassedSpec]),
    "browser-report-2/test-results/report.json": retriedReport([failedBothTriesSpec]),
  });
  assert.deepEqual(readRunFailures(broken, CI_RUN), []);
});

test("ten burn-in machines' one-run lists count a test that failed on three as 3 of 10, and leave out one that never failed", () => {
  const oneRun = (isFailed) => ({
    name: BURN_IN_FLAKY.name,
    runs: 1,
    failures: isFailed ? 1 : 0,
    message: isFailed ? "Timed out" : "",
  });
  const steady = {
    name: "[wnba] page.spec.mjs:80 > a steady test",
    runs: 1,
    failures: 0,
    message: "",
  };
  const files = {};
  for (let machine = 1; machine <= 10; machine += 1) {
    files[`burn-in-flaky-${machine}/burn-in-flaky.json`] = [oneRun(machine <= 3), steady];
  }
  const failed = readRunFailures(writeRunFolder(files), CI_RUN);
  assert.deepEqual(
    failed.map(({ name, runs, failures }) => ({ name, runs, failures })),
    [{ name: BURN_IN_FLAKY.name, runs: 10, failures: 3 }],
  );
});

test("a test only a CI run found names that run as its last, and one found in two runs names the newer", async () => {
  const earlier = { url: nameRunUrl(1), at: "2026-10-09T12:00:00Z" };
  const later = { url: nameRunUrl(7), at: "2026-10-09T18:00:00Z" };
  const test1 = { name: RETRY_PASSED, runs: 2, failures: 1, message: "Expected: null" };
  const merged = mergeTestRuns([[{ ...test1, foundIn: later }], [{ ...test1, foundIn: earlier }]]);
  assert.deepEqual(merged[0].foundIn, later);
  assert.deepEqual(mergeTestRuns([[{ ...test1, foundIn: earlier }], [test1]])[0].foundIn, earlier);

  const github = createFakeGitHub([]);
  await post(github, [{ ...test1, foundIn: earlier }], WITH_ROUTINE);
  const [opened, fired] = github.written;
  assert.equal(readTable(opened.body.body)[0].lastRun, nameRunUrl(1));
  assert.match(
    fired.body.text,
    new RegExp(`a test its retry passed\`, in \\[its run\\]\\(${nameRunUrl(1)}\\)`),
  );
  assert.doesNotMatch(fired.body.text, new RegExp(RUN_URL.replaceAll("/", "\\/") + "\\)"));
});

/** @typedef {import("../worker/report-flaky-tests.mjs").FlakyRun} FlakyRun */
/** @typedef {import("../worker/report-flaky-tests.mjs").CountedArtifact} CountedArtifact */

/**
 * Downloads that hand each try a folder of its artifacts, each in a folder of its own, keeping
 * each try asked for.
 * @param {Record<number, Record<string, unknown>>} filesById each artifact's files, by path in it
 */
function createFakeDownloads(filesById) {
  /** @type {FlakyRun[]} */
  const downloaded = [];
  /** @param {FlakyRun} run */
  const download = async (run) => {
    downloaded.push(run);
    const files = run.artifacts.flatMap(({ id }) =>
      Object.entries(filesById[id] ?? {}).map(([path, content]) => [`${id}/${path}`, content]),
    );
    return writeRunFolder(Object.fromEntries(files));
  };
  return { download, downloaded };
}

const UNCOUNTED = { counted: [], countedBefore: 0 };

/** @param {FlakyRun[]} runs */
const listTries = (runs) =>
  runs.map(({ id, artifacts }) => [id, artifacts.map((artifact) => artifact.id)]);

/**
 * @param {object} night
 * @param {ReturnType<typeof createFakeRunsApi>["github"]} night.github
 * @param {ReturnType<typeof createFakeDownloads>["download"]} night.download
 * @param {import("../worker/report-flaky-tests.mjs").Ledger} [night.ledger]
 * @param {Date} [night.now]
 * @param {any[]} [night.nightReports]
 */
const collect = ({ github, download, ledger = UNCOUNTED, now = TONIGHT, nightReports = [] }) =>
  collectFailedTests({ nightReports, github, night: { url: RUN_URL, now }, ledger, download });

/**
 * The body a night's report writes to the open issue with this body.
 * @param {object} night
 * @param {string} night.body
 * @param {import("../worker/report-flaky-tests.mjs").TestRuns[]} night.failed
 * @param {CountedArtifact[]} night.counted
 * @param {Date} night.now
 * @param {import("../worker/report-flaky-tests.mjs").CollectionStatus} [night.collection]
 */
async function postNight({ body, failed, counted, now, collection }) {
  const github = createFakeGitHub([{ number: 5, title: ISSUE_TITLE, body }]);
  await postReport({
    repository: REPOSITORY,
    failed,
    counted,
    collection,
    runUrl: RUN_URL,
    now,
    fetchImpl: github.fetchImpl,
    env: { GH_TOKEN: "token" },
  });
  return github.written[0].body.body;
}

const RETRY_PASSED_REPORT = { "test-results/report.json": retriedReport([retryPassedSpec]) };
const BROKEN_REPORT = { "test-results/report.json": retriedReport([failedBothTriesSpec]) };
const BURN_IN_LIST = { "burn-in-flaky.json": [BURN_IN_FLAKY] };
const OPEN_BODY = renderTable([tableRow({ name: AT_REST, lastSeen: "2026-10-09" })]);
const ONE_REPORT = {
  ciRuns: [{ id: 1, updated_at: "2026-10-09T12:00:00Z", tries: ["2026-10-09T11:00:00Z"] }],
  artifacts: [{ id: 11, name: "browser-report-1", created_at: "2026-10-09T11:30:00Z", run: 1 }],
};
const NEXT_NIGHT = new Date("2026-10-11T07:40:00Z");

test("a failed download leaves the whole try uncounted while other runs and tonight report, then retries it once", async () => {
  const state = {
    ciRuns: [
      { id: 1, updated_at: "2026-10-09T12:00:00Z", tries: ["2026-10-09T11:00:00Z"] },
      { id: 2, updated_at: "2026-10-09T14:00:00Z", tries: ["2026-10-09T13:00:00Z"] },
      { id: 3, updated_at: "2026-10-09T16:00:00Z", tries: ["2026-10-09T15:00:00Z"] },
    ],
    artifacts: [
      { id: 11, name: "browser-report-1", created_at: "2026-10-09T11:30:00Z", run: 1 },
      { id: 21, name: "browser-report-1", created_at: "2026-10-09T13:30:00Z", run: 2 },
      { id: 22, name: "browser-report-2", created_at: "2026-10-09T13:35:00Z", run: 2 },
      { id: 31, name: "burn-in-flaky-1", created_at: "2026-10-09T15:30:00Z", run: 3 },
    ],
  };
  const { download, downloaded } = createFakeDownloads({
    11: RETRY_PASSED_REPORT,
    21: RETRY_PASSED_REPORT,
    22: BROKEN_REPORT,
    31: BURN_IN_LIST,
  });
  const first = await collect({
    github: createFakeRunsApi(state).github,
    nightReports: [nightReport],
    download: async (run) => {
      const directory = await download(run);
      if (run.id === 2) throw new Error("HTTP 503 downloading the second shard");
      return directory;
    },
  });

  assert.deepEqual(
    first.counted.map(({ id }) => id),
    [11, 31],
  );
  assert.deepEqual(
    first.skipped.map(({ id, artifacts }) => [id, artifacts.map(({ id }) => id)]),
    [[2, [21, 22]]],
  );
  assert.deepEqual(
    Object.fromEntries(first.failed.map(({ name, foundIn }) => [name, foundIn?.url])),
    {
      [LAST_DRAWN]: RUN_URL,
      [AT_REST]: RUN_URL,
      [RETRY_PASSED]: nameRunUrl(1),
      [BURN_IN_FLAKY.name]: nameRunUrl(3),
    },
  );
  const stale = tableRow({ name: "stale test", lastSeen: "2026-10-01" });
  const body = await postNight({ body: renderTable([stale]), ...first, now: TONIGHT });
  assert.ok(!readTable(body).some(({ name }) => name === stale.name));
  assert.deepEqual(readCounted(body), first.counted);

  const second = await collect({
    github: createFakeRunsApi(state).github,
    download,
    ledger: readLedger({ body, updated_at: TONIGHT.toISOString() }),
    now: NEXT_NIGHT,
  });
  assert.deepEqual(second.failed, [], "the recovered shard makes this a broken try, not flaky");
  assert.deepEqual(second.skipped, []);
  assert.deepEqual(
    second.counted.map(({ id }) => id),
    [21, 22],
  );
  assert.deepEqual(listTries(downloaded), [
    [1, [11]],
    [2, [21, 22]],
    [3, [31]],
    [2, [21, 22]],
  ]);
  const nextBody = await postNight({ body, ...second, now: NEXT_NIGHT });
  assert.equal(readTable(nextBody).find(({ name }) => name === RETRY_PASSED)?.failures, 1);
  assert.deepEqual(
    await collect({
      github: createFakeRunsApi(state).github,
      download,
      ledger: readLedger({ body: nextBody, updated_at: NEXT_NIGHT.toISOString() }),
      now: NEXT_NIGHT,
    }),
    { failed: [], counted: [], skipped: [] },
  );
  assert.equal(downloaded.length, 4);
});

test("when every CI download fails the nightly results can still prune and update the table", async () => {
  const result = await collect({
    github: createFakeRunsApi(ONE_REPORT).github,
    nightReports: [nightReport],
    download: async () => {
      throw new Error("HTTP 503");
    },
  });
  assert.deepEqual(result.counted, []);
  assert.deepEqual(
    result.skipped.map(({ id }) => id),
    [1],
  );
  assert.deepEqual(
    result.failed.map(({ name }) => name),
    [LAST_DRAWN, AT_REST],
  );
  const body = await postNight({
    body: renderTable([tableRow({ name: "stale test", lastSeen: "2026-10-01" })]),
    ...result,
    now: TONIGHT,
  });
  assert.deepEqual(
    readTable(body).map(({ name }) => name),
    [LAST_DRAWN, AT_REST],
  );
  assert.deepEqual(readCounted(body), []);
});

test("the nightly command posts before failing skipped downloads, reports the cause, and closes the artifact descriptor", () => {
  const directory = mkdtempSync(join(tmpdir(), "nightly-command-"));
  const preload = join(directory, "preload.mjs");
  const report = join(directory, "report.json");
  const written = join(directory, "written.json");
  const issue = {
    number: 5,
    title: ISSUE_TITLE,
    body: renderTable([tableRow({ name: "stale test", lastSeen: "2000-01-01" })]),
  };
  writeFileSync(report, JSON.stringify(nightReport));
  writeFileSync(
    preload,
    `import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { fstatSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { Readable } from "node:stream";

let descriptor;
childProcess.spawn = (command, args, options) => {
  if (command !== "gh") throw new Error("unexpected command");
  descriptor = options.stdio[1];
  const child = Object.assign(new EventEmitter(), {
    stderr: Readable.from([Buffer.from("artifact download unavailable\\nmore detail")]),
    kill: () => true,
  });
  child.stderr.on("end", () => child.emit("close", 1, null));
  return child;
};
syncBuiltinESMExports();
process.on("exit", () => {
  try {
    fstatSync(descriptor);
    console.error("artifact descriptor left open");
    process.exitCode = 2;
  } catch (error) {
    if (error.code !== "EBADF") throw error;
    console.log("artifact descriptor closed");
  }
});

const now = new Date().toISOString();
globalThis.fetch = async (url, init) => {
  const { pathname } = new URL(url);
  if (pathname.endsWith("/issues")) return Response.json([${JSON.stringify(issue)}]);
  if (pathname.endsWith("/actions/artifacts")) return Response.json({ artifacts: [{
    id: 11, name: "browser-report-1", created_at: now, expired: false,
    workflow_run: { id: 1, repository_id: 1, head_repository_id: 1 }
  }] });
  if (pathname.endsWith("/actions/runs/1")) return Response.json({
    status: "completed", html_url: ${JSON.stringify(nameRunUrl(1))},
    updated_at: now, run_attempt: 1, run_started_at: now
  });
  if (pathname.endsWith("/issues/5") && init.method === "PATCH") {
    writeFileSync(${JSON.stringify(written)}, init.body);
    return Response.json({ number: 5 });
  }
  if (pathname.endsWith("/issues/5/comments")) return Response.json({});
  throw new Error("unexpected API request");
};
`,
  );
  const script = fileURLToPath(new URL("../worker/report-flaky-tests.mjs", import.meta.url));
  const result = spawnSync(process.execPath, ["--import", preload, script, report], {
    encoding: "utf8",
    env: { PATH: process.env.PATH, GITHUB_REPOSITORY: REPOSITORY, RUN_URL },
  });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stdout, /Updated #5:/, result.stderr);
  assert.match(result.stdout, /artifact descriptor closed/);
  assert.match(result.stderr, /CI run 1's artifacts \(11\).*artifact download unavailable/);
  const { body } = JSON.parse(readFileSync(written, "utf8"));
  assert.deepEqual(
    readTable(body).map(({ name }) => name),
    [LAST_DRAWN, AT_REST],
  );
  assert.deepEqual(readCounted(body), []);
  assert.equal(readSweep(body).complete, false);
  assert.deepEqual(readSweep(body).unavailable, [11]);
  assert.equal(readSweep(body).lastSuccess, null);
});

test("a run tried again before a night judges each try on its own, and counts its first try's report once", async () => {
  const { github } = createFakeRunsApi({
    ciRuns: [
      {
        id: 8,
        updated_at: "2026-10-09T09:40:00Z",
        tries: ["2026-10-09T06:00:00Z", "2026-10-09T09:00:00Z"],
      },
    ],
    artifacts: [
      { id: 81, name: "browser-report-1", created_at: "2026-10-09T06:30:00Z", run: 8 },
      { id: 82, name: "browser-report-1", created_at: "2026-10-09T09:30:00Z", run: 8 },
      { id: 83, name: "burn-in-flaky-1", created_at: "2026-10-09T09:35:00Z", run: 8 },
    ],
  });
  const { download, downloaded } = createFakeDownloads({
    81: RETRY_PASSED_REPORT,
    82: BROKEN_REPORT,
    83: BURN_IN_LIST,
  });

  const { failed, counted } = await collect({ github, download });

  assert.deepEqual(listTries(downloaded), [
    [8, [81]],
    [8, [82, 83]],
  ]);
  assert.deepEqual(
    failed.map(({ name, runs, failures }) => [name, runs, failures]),
    [
      [BURN_IN_FLAKY.name, 10, 2],
      [RETRY_PASSED, 2, 1],
    ],
  );
  assert.deepEqual(counted.map(({ id }) => id).toSorted(), [81, 82, 83]);
});

test("a run tried again days after it began is found, and only its new try is counted", async () => {
  const { github, asked } = createFakeRunsApi({
    ciRuns: [
      {
        id: 9,
        updated_at: "2026-10-09T10:40:00Z",
        tries: ["2026-10-04T10:00:00Z", "2026-10-09T10:00:00Z"],
      },
    ],
    artifacts: [
      { id: 91, name: "browser-report-1", created_at: "2026-10-04T10:30:00Z", run: 9 },
      { id: 92, name: "browser-report-1", created_at: "2026-10-09T10:30:00Z", run: 9 },
    ],
  });
  const { download, downloaded } = createFakeDownloads({ 92: RETRY_PASSED_REPORT });

  const { failed, counted } = await collect({
    github,
    download,
    ledger: { counted: [{ id: 91, at: "2026-10-04T10:30:00Z" }], countedBefore: 0 },
  });

  assert.deepEqual(listTries(downloaded), [[9, [92]]]);
  assert.deepEqual(
    failed.map(({ name, foundIn }) => [name, foundIn]),
    [[RETRY_PASSED, { url: nameRunUrl(9), at: "2026-10-09T10:40:00Z" }]],
  );
  assert.deepEqual(counted, [{ id: 92, at: "2026-10-09T10:30:00Z" }]);
  assert.ok(asked.every((path) => !path.includes("created")));
});

test("an artifact the table has counted is never counted again", async () => {
  const { download, downloaded } = createFakeDownloads({ 11: RETRY_PASSED_REPORT });
  const first = await collect({ github: createFakeRunsApi(ONE_REPORT).github, download });
  const body = await postNight({ body: OPEN_BODY, ...first, now: TONIGHT });

  const second = await collect({
    github: createFakeRunsApi(ONE_REPORT).github,
    download,
    ledger: readLedger({ body, updated_at: TONIGHT.toISOString() }),
    now: NEXT_NIGHT,
  });
  const nextBody = await postNight({ body, ...second, now: NEXT_NIGHT });

  assert.deepEqual(listTries(downloaded), [[1, [11]]]);
  assert.deepEqual(second, { failed: [], counted: [], skipped: [] });
  assert.deepEqual(readCounted(nextBody), [{ id: 11, at: "2026-10-09T11:30:00Z" }]);
  assert.equal(readTable(nextBody).find((row) => row.name === RETRY_PASSED)?.failures, 1);
});

test("a night whose report doesn't land leaves its artifacts to the next night", async () => {
  const { download, downloaded } = createFakeDownloads({ 11: RETRY_PASSED_REPORT });
  const issues = [{ number: 5, title: ISSUE_TITLE, body: OPEN_BODY }];
  /** @type {typeof fetch} */
  const failingWrites = async (_url, init) =>
    (init?.method ?? "GET") === "GET" ? Response.json(issues) : new Response("", { status: 502 });
  const first = await collect({ github: createFakeRunsApi(ONE_REPORT).github, download });
  await assert.rejects(
    postReport({
      repository: REPOSITORY,
      ...first,
      runUrl: RUN_URL,
      now: TONIGHT,
      fetchImpl: failingWrites,
      env: { GH_TOKEN: "token" },
    }),
    /GitHub answered 502/,
  );

  const second = await collect({
    github: createFakeRunsApi(ONE_REPORT).github,
    download,
    ledger: readLedger({ ...issues[0], updated_at: "2026-10-09T07:40:00Z" }),
    now: NEXT_NIGHT,
  });

  assert.deepEqual(listTries(downloaded), [
    [1, [11]],
    [1, [11]],
  ]);
  assert.deepEqual(
    second.failed.map(({ name }) => name),
    [RETRY_PASSED],
  );
});

test("a run still going waits, and once it ends its try's reports are judged together", async () => {
  const shard1 = { id: 101, name: "browser-report-1", created_at: "2026-10-10T07:30:00Z", run: 10 };
  const shard2 = { id: 102, name: "browser-report-2", created_at: "2026-10-10T07:50:00Z", run: 10 };
  const tries = ["2026-10-10T07:00:00Z"];
  const { download, downloaded } = createFakeDownloads({
    101: RETRY_PASSED_REPORT,
    102: BROKEN_REPORT,
  });
  const going = createFakeRunsApi({
    ciRuns: [{ id: 10, tries, status: "in_progress", updated_at: "2026-10-10T07:30:00Z" }],
    artifacts: [shard1],
  });
  assert.deepEqual(await collect({ github: going.github, download }), {
    failed: [],
    counted: [],
    skipped: [],
  });

  const ended = createFakeRunsApi({
    ciRuns: [{ id: 10, tries, updated_at: "2026-10-10T07:55:00Z" }],
    artifacts: [shard1, shard2],
  });
  const next = await collect({ github: ended.github, download, now: NEXT_NIGHT });

  assert.deepEqual(listTries(downloaded), [[10, [101, 102]]]);
  assert.deepEqual(next.failed, []);
  assert.deepEqual(next.counted.map(({ id }) => id).toSorted(), [101, 102]);
});

test("the issue's list of counted artifacts keeps those made in the table's week, with the night's", async () => {
  const body = renderTable(
    [tableRow({ name: AT_REST, lastSeen: "2026-10-09" })],
    [
      { id: 1, at: "2026-10-03T23:59:59Z" },
      { id: 2, at: "2026-10-04T00:00:00Z" },
    ],
  );

  const written = await postNight({
    body,
    failed: [],
    counted: [{ id: 3, at: "2026-10-09T12:00:00Z" }],
    now: TONIGHT,
  });

  assert.deepEqual(readCounted(written), [
    { id: 2, at: "2026-10-04T00:00:00Z" },
    { id: 3, at: "2026-10-09T12:00:00Z" },
  ]);
  assert.deepEqual(readCounted(null), []);
});

test("a night's report holds its own tests, found in it, and each CI run's it counted, found in theirs", async () => {
  const { github } = createFakeRunsApi({
    ciRuns: [
      { id: 1, updated_at: "2026-10-09T12:00:00Z", tries: ["2026-10-09T11:00:00Z"] },
      { id: 7, updated_at: "2026-10-09T18:00:00Z", tries: ["2026-10-09T17:00:00Z"] },
    ],
    artifacts: [
      { id: 11, name: "browser-report-3", created_at: "2026-10-09T11:30:00Z", run: 1 },
      { id: 71, name: "burn-in-flaky-1", created_at: "2026-10-09T17:30:00Z", run: 7 },
    ],
  });
  const { download } = createFakeDownloads({ 11: RETRY_PASSED_REPORT, 71: BURN_IN_LIST });

  const { failed } = await collect({ github, download, nightReports: [nightReport] });

  assert.deepEqual(Object.fromEntries(failed.map(({ name, foundIn }) => [name, foundIn?.url])), {
    [LAST_DRAWN]: RUN_URL,
    [AT_REST]: RUN_URL,
    [RETRY_PASSED]: nameRunUrl(1),
    [BURN_IN_FLAKY.name]: nameRunUrl(7),
  });
});

test("the first night after the issue's body lists what it counted takes each artifact made before the issue's last edit as counted", async () => {
  const issue = {
    body: OPEN_BODY.replace(/\n<!-- flaky-counted .*? -->/, ""),
    updated_at: "2026-10-09T08:00:00Z",
  };
  const state = {
    ciRuns: [
      { id: 1, updated_at: "2026-10-09T07:40:00Z", tries: ["2026-10-09T07:00:00Z"] },
      { id: 2, updated_at: "2026-10-09T09:40:00Z", tries: ["2026-10-09T09:00:00Z"] },
    ],
    artifacts: [
      { id: 11, name: "browser-report-1", created_at: "2026-10-09T07:30:00Z", run: 1 },
      { id: 21, name: "browser-report-1", created_at: "2026-10-09T09:30:00Z", run: 2 },
    ],
  };
  const { download, downloaded } = createFakeDownloads({
    11: RETRY_PASSED_REPORT,
    21: RETRY_PASSED_REPORT,
  });
  const ledger = readLedger(issue);
  assert.deepEqual(ledger, { counted: [], countedBefore: Date.parse(issue.updated_at) });

  const first = await collect({ github: createFakeRunsApi(state).github, download, ledger });
  const body = await postNight({ body: issue.body, ...first, now: TONIGHT });
  const second = await collect({
    github: createFakeRunsApi(state).github,
    download,
    ledger: readLedger({ body, updated_at: TONIGHT.toISOString() }),
    now: NEXT_NIGHT,
  });

  assert.deepEqual(listTries(downloaded), [[2, [21]]]);
  assert.equal(first.failed.find(({ name }) => name === RETRY_PASSED)?.failures, 1);
  assert.deepEqual(
    readCounted(body).map(({ id }) => id),
    [11, 21],
  );
  assert.deepEqual(second, { failed: [], counted: [], skipped: [] });
  assert.deepEqual(readLedger({ body, updated_at: TONIGHT.toISOString() }).countedBefore, 0);
  assert.deepEqual(readLedger(undefined), UNCOUNTED);
});

const DOWNLOAD_RUN = {
  id: 1,
  foundIn: { url: RUN_URL, at: TONIGHT.toISOString() },
  artifacts: [{ id: 11, name: "browser-report-1", at: TONIGHT.toISOString() }],
};

/** @param {import("../worker/report-flaky-tests.mjs").RunCommand} executeCommand */
const downloadWith = (executeCommand) => downloadRun(DOWNLOAD_RUN, { executeCommand });

test("a stalled artifact download is killed within the collection's remaining budget", async () => {
  let timeout;
  await assert.rejects(
    downloadRun(DOWNLOAD_RUN, {
      deadline: 100,
      readTime: () => 0,
      executeCommand: (command, args, options) => {
        assert.equal(command, "gh");
        timeout = options.timeout;
        return runCommand(
          process.execPath,
          ["-e", "process.on('SIGTERM', () => {}); setTimeout(() => {}, 5000)"],
          options,
        );
      },
    }),
    /ETIMEDOUT/,
  );
  assert.ok(timeout > 0 && timeout <= 100);
});

test("a failed command's error carries its exit and what it wrote to stderr", async () => {
  await assert.rejects(
    runCommand(process.execPath, ["-e", "console.error('HTTP 503'); process.exit(1)"], {
      stdio: ["ignore", "ignore", "pipe"],
      timeout: 5000,
    }),
    (error) => {
      const failure = /** @type {Error & { stderr: Buffer }} */ (error);
      assert.match(failure.message, /exit 1/);
      assert.equal(failure.stderr.toString().trim(), "HTTP 503");
      return true;
    },
  );
});

test("a finished command leaves no kill timer holding the process open", async () => {
  const countTimers = () =>
    process.getActiveResourcesInfo().filter((resource) => resource === "Timeout").length;
  /** @type {import("../worker/report-flaky-tests.mjs").CommandOptions} */
  const options = { stdio: ["ignore", "ignore", "pipe"], timeout: 60_000 };
  const before = countTimers();
  await runCommand(process.execPath, ["-e", ""], options);
  await assert.rejects(runCommand(process.execPath, ["-e", "process.exit(1)"], options));
  await assert.rejects(runCommand("no-such-command", [], options), { code: "ENOENT" });
  assert.equal(countTimers(), before);
});

test("unzip has its own bound and a stalled unzip leaves the try unavailable", async () => {
  const commands = [];
  await assert.rejects(
    downloadWith(async (command, args, options) => {
      commands.push(command);
      if (command === "gh") {
        assert.equal(options.timeout, 30000);
        return;
      }
      assert.equal(command, "unzip");
      assert.equal(options.timeout, 10000);
      throw new Error("unzip stalled");
    }),
    /unzip stalled/,
  );
  assert.deepEqual(commands, ["gh", "unzip"]);
});

test("a transient download retries once with a truncated file, then unzips", async () => {
  let tries = 0;
  const commands = [];
  const directory = await downloadWith(async (command, args, options) => {
    commands.push(command);
    if (command === "unzip") return;
    tries += 1;
    const zip = /** @type {number[]} */ (options.stdio)[1];
    if (tries === 1) {
      writeFileSync(zip, "partial and longer");
      throw Object.assign(new Error("download failed"), { stderr: Buffer.from("HTTP 503") });
    }
    writeFileSync(zip, "whole");
  });
  try {
    assert.equal(readFileSync(join(directory, "11.zip"), "utf8"), "whole");
    assert.deepEqual(commands, ["gh", "gh", "unzip"]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("permanent download errors never retry, and transient failures retry at most once", async () => {
  for (const [message, expected] of /** @type {[string, number][]} */ ([
    ["HTTP 401 authentication failed", 1],
    ["HTTP 403 forbidden", 1],
    ["destination policy denied: ECONNRESET", 1],
    ["configuration error", 1],
    ["HTTP 404", 1],
    ["HTTP 503", 2],
    ["ECONNRESET", 2],
  ])) {
    let calls = 0;
    await assert.rejects(
      downloadWith(async () => {
        calls += 1;
        throw new Error(message);
      }),
    );
    assert.equal(calls, expected, message);
  }
});

test("a download leaves the connection fetch keeps alive able to see the server close it", () => {
  const directory = mkdtempSync(join(tmpdir(), "idle-connection-"));
  const bin = join(directory, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "gh"), "#!/bin/sh\nsleep 1\n", { mode: 0o755 });
  writeFileSync(join(bin, "unzip"), "#!/bin/sh\n", { mode: 0o755 });
  const server = join(directory, "server.mjs");
  writeFileSync(
    server,
    `import { createServer } from "node:net";
const server = createServer((socket) => {
  socket.on("error", () => {});
  socket.setTimeout(200, () => socket.resetAndDestroy());
  socket.on("data", () =>
    socket.write("HTTP/1.1 200 OK\\r\\nContent-Length: 2\\r\\nConnection: keep-alive\\r\\n\\r\\nok"),
  );
});
server.listen(0, "127.0.0.1", () => console.log(server.address().port));
`,
  );
  const client = join(directory, "client.mjs");
  writeFileSync(
    client,
    `import { spawn } from "node:child_process";
import { rmSync } from "node:fs";
import { setTimeout as wait } from "node:timers/promises";
import { downloadRun } from ${JSON.stringify(new URL("../worker/report-flaky-tests.mjs", import.meta.url).href)};

const server = spawn(process.execPath, [${JSON.stringify(server)}], { stdio: ["ignore", "pipe", "inherit"] });
const port = await new Promise((resolve) => server.stdout.once("data", (data) => resolve(String(data).trim())));
const url = "http://127.0.0.1:" + port + "/";
try {
  await (await fetch(url)).text();
  await wait(50);
  rmSync(await downloadRun(${JSON.stringify(DOWNLOAD_RUN)}), { recursive: true, force: true });
  console.log("after the download:", await (await fetch(url)).text());
} catch (error) {
  console.log("after the download:", error.message, error.cause?.code);
} finally {
  server.kill();
}
`,
  );
  try {
    const result = spawnSync(process.execPath, [client], {
      encoding: "utf8",
      env: { PATH: `${bin}:${process.env.PATH}` },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), "after the download: ok");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("the collection deadline leaves later tries untouched and eligible while partial results publish", async () => {
  const second = {
    ciRuns: [
      ...ONE_REPORT.ciRuns,
      { id: 2, updated_at: "2026-10-09T14:00:00Z", tries: ["2026-10-09T13:00:00Z"] },
    ],
    artifacts: [
      ...ONE_REPORT.artifacts,
      { id: 21, name: "browser-report-1", created_at: "2026-10-09T13:30:00Z", run: 2 },
    ],
  };
  const { download, downloaded } = createFakeDownloads({
    11: RETRY_PASSED_REPORT,
    21: RETRY_PASSED_REPORT,
  });
  let elapsed = 0;
  const result = await collectFailedTests({
    github: createFakeRunsApi(second).github,
    nightReports: [],
    night: { url: RUN_URL, now: TONIGHT },
    ledger: UNCOUNTED,
    deadline: 100,
    readTime: () => elapsed,
    download: async (run) => {
      const directory = await download(run);
      elapsed = 100;
      return directory;
    },
  });
  assert.deepEqual(
    result.counted.map(({ id }) => id),
    [11],
  );
  assert.deepEqual(
    result.skipped.map(({ id }) => id),
    [],
  );
  const collection = describeCollection(result);
  assert.deepEqual(collection, {
    complete: false,
    unavailable: [],
    deferred: [21],
    problem: "collection deadline reached",
  });
  assert.deepEqual(listTries(downloaded), [[1, [11]]]);
  const body = await postNight({
    body: OPEN_BODY,
    ...result,
    now: TONIGHT,
    collection,
  });
  assert.deepEqual(
    readCounted(body).map(({ id }) => id),
    [11],
  );
  assert.equal(readSweep(body).complete, false);
  assert.match(body, /Deferred artifacts: 21/);
  assert.match(body, /Collection stopped: collection deadline reached/);
  assert.doesNotMatch(body, /Unavailable artifacts:/);
  const recovered = await collect({
    github: createFakeRunsApi(second).github,
    download,
    ledger: readLedger({ body, updated_at: TONIGHT.toISOString() }),
  });
  assert.deepEqual(
    recovered.counted.map(({ id }) => id),
    [21],
  );
});

test("a stalled GitHub listing ends collection without consuming publication time", async () => {
  const result = await collectFailedTests({
    github: async () => new Promise(() => {}),
    nightReports: [nightReport],
    night: { url: RUN_URL, now: TONIGHT },
    ledger: UNCOUNTED,
    deadline: Date.now() + 25,
  });
  assert.match(result.problem, /collection deadline/);
  assert.deepEqual(result.counted, []);
  const body = await postNight({
    body: OPEN_BODY,
    ...result,
    now: TONIGHT,
    collection: describeCollection(result),
  });
  assert.equal(readTable(body).length, 2);
  assert.match(body, /Collection stopped:.*collection deadline/);
});

test("repeated incomplete sweeps preserve last success and a later full sweep advances it", async () => {
  const complete = { complete: true, unavailable: [] };
  const initial = await postNight({
    body: OPEN_BODY,
    failed: [],
    counted: [],
    now: TONIGHT,
    collection: complete,
  });
  assert.equal(readSweep(initial).lastSuccess, TONIGHT.toISOString());
  let body = initial;
  for (const problem of ["download unavailable", "collection deadline reached"]) {
    body = await postNight({
      body,
      failed: [],
      counted: [],
      now: NEXT_NIGHT,
      collection: { complete: false, unavailable: [11], problem },
    });
    assert.equal(readSweep(body).lastSuccess, TONIGHT.toISOString());
    assert.equal(readSweep(body).complete, false);
  }
  body = await postNight({ body, failed: [], counted: [], now: NEXT_NIGHT, collection: complete });
  assert.equal(readSweep(body).lastSuccess, NEXT_NIGHT.toISOString());
  assert.equal(readSweep(body).complete, true);
});

test("the sweep text shows Eastern times, missing history and bounded artifact lists", () => {
  const sweep = {
    complete: false,
    checkedAt: "2026-10-23T12:00:00.000Z",
    lastSuccess: "2026-01-23T12:00:00.000Z",
    unavailable: Array.from({ length: 23 }, (_, index) => index + 1),
    deferred: Array.from({ length: 21 }, (_, index) => index + 101),
  };
  const body = renderTable([], [], sweep);
  assert.equal(
    normalizeSpaces(
      body.split("\n").find((line) => line.startsWith("Collection of completed CI tries:")),
    ),
    "Collection of completed CI tries: **incomplete** (Oct 23, 2026, 8:00:00 AM EDT). Last complete sweep: Jan 23, 2026, 7:00:00 AM EST.",
  );
  assert.ok(
    body.includes(
      "Unavailable artifacts: 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20 (+3 more).",
    ),
  );
  assert.ok(
    body.includes(
      "Deferred artifacts: 101, 102, 103, 104, 105, 106, 107, 108, 109, 110, 111, 112, 113, 114, 115, 116, 117, 118, 119, 120 (+1 more).",
    ),
  );
  assert.ok(
    renderTable([], [], { ...sweep, lastSuccess: null }).includes(
      "Last complete sweep: not recorded.",
    ),
  );
});

test("an empty incomplete report stays visible and a closed report preserves last success", async () => {
  const body = renderTable([], [{ id: 11, at: TONIGHT.toISOString() }], {
    complete: true,
    unavailable: [],
    checkedAt: TONIGHT.toISOString(),
    lastSuccess: TONIGHT.toISOString(),
  });
  const github = createFakeGitHub([{ number: 5, title: ISSUE_TITLE, body, state: "closed" }]);
  await postReport({
    repository: REPOSITORY,
    failed: [],
    collection: { complete: false, unavailable: [11] },
    runUrl: RUN_URL,
    now: NEXT_NIGHT,
    fetchImpl: github.fetchImpl,
  });
  assert.equal(github.written[0].body.state, "open");
  assert.equal(readSweep(github.written[0].body.body).lastSuccess, TONIGHT.toISOString());
  assert.deepEqual(readCounted(github.written[0].body.body), [
    { id: 11, at: TONIGHT.toISOString() },
  ]);
  assert.deepEqual(readTable(github.written[0].body.body), []);
  assert.equal(readSweep(OPEN_BODY), null);
});

test("the report step reserves the publication and fix-routine budgets after collection", () => {
  const report = readRepoFile(".github/workflows/flaky.yml").split("  report:\n")[1];
  const jobMinutes = Number(report.match(/^ {4}timeout-minutes: (\d+)/m)?.[1]);
  const publish = report.split("      - name: Update the flaky-test report\n")[1];
  const stepMinutes = Number(publish.match(/^ {8}timeout-minutes: (\d+)/m)?.[1]);
  assert.ok(
    stepMinutes * 60000 >= COLLECTION_TIMEOUT_MS + PUBLICATION_TIMEOUT_MS + ROUTINE_TIMEOUT_MS,
  );
  assert.ok(jobMinutes > stepMinutes, "checkout and artifact setup keep time outside the step");
});

test("a first incomplete report without failures exposes the gap without starting a fix routine", async () => {
  const github = createFakeGitHub([]);
  await postReport({
    repository: REPOSITORY,
    failed: [],
    runUrl: RUN_URL,
    now: TONIGHT,
    collection: { complete: false, unavailable: [11] },
    fetchImpl: github.fetchImpl,
    env: WITH_ROUTINE,
  });
  assert.equal(github.written.length, 1);
  assert.equal(github.written[0].body.title, ISSUE_TITLE);
  assert.equal(readSweep(github.written[0].body.body).lastSuccess, null);
  assert.deepEqual(readTable(github.written[0].body.body), []);
});

test("report discovery stops on the first matching page instead of reading older history", async () => {
  for (const count of [99, 199]) {
    /** @type {Parameters<typeof createFakeGitHub>[0]} */
    const issues = Array.from({ length: count }, (_, index) => ({
      number: index + 10,
      title: "Unrelated",
    }));
    issues.push({ number: 5, title: ISSUE_TITLE, body: OPEN_BODY });
    issues.push({ number: 6, title: "Older history" });
    const github = createFakeGitHub(issues);
    await post(github, []);
    assert.equal(github.reads.length, Math.ceil((count + 1) / 100));
    assert.ok(github.reads.every((url) => new URL(url).searchParams.get("state") === "open"));
    assert.equal(github.written[0].path, `/repos/${REPOSITORY}/issues/5`);
  }
});

test("a complete clean night refreshes a closed report without claiming to close it again", async () => {
  const github = createFakeGitHub([
    { number: 5, title: ISSUE_TITLE, state: "closed", body: renderTable([]) },
  ]);
  const logged = await post(github, []);
  assert.equal(github.written.length, 1);
  assert.equal(github.written[0].path, `/repos/${REPOSITORY}/issues/5`);
  assert.equal(github.written[0].body.state, undefined);
  assert.equal(github.written[0].body.state_reason, undefined);
  assert.equal(readSweep(github.written[0].body.body).complete, true);
  assert.match(logged, /Refreshed closed report #5/);
  assert.doesNotMatch(logged, /Closed #5/);
});

test(
  "a stalled publication lookup is bounded independently of collection",
  { timeout: 2000 },
  async () => {
    await assert.rejects(
      postReport({
        repository: REPOSITORY,
        failed: [],
        runUrl: RUN_URL,
        fetchImpl: async () => new Promise(() => {}),
        deadline: Date.now() + 25,
      }),
      /publication deadline reached/,
    );
  },
);

test("an unzip failure removes the download's temporary folder", async () => {
  let directory;
  await assert.rejects(
    downloadWith(async (command, arguments_) => {
      if (command === "gh") {
        const match = arguments_[1].match(/\/(\d+)\/zip$/);
        assert.equal(Number(match[1]), 11);
        return;
      }
      directory = dirname(arguments_[1]);
      assert.equal(existsSync(directory), true);
      throw new Error("unzip failed");
    }),
    /unzip failed/,
  );
  assert.ok(directory);
  assert.equal(existsSync(directory), false);
});

test("a successfully read try removes its temporary folder after counting", async () => {
  const { download } = createFakeDownloads({ 11: RETRY_PASSED_REPORT });
  let directory;
  const result = await collect({
    github: createFakeRunsApi(ONE_REPORT).github,
    download: async (run) => {
      directory = await download(run);
      assert.equal(existsSync(directory), true);
      return directory;
    },
  });
  assert.deepEqual(
    result.counted.map(({ id }) => id),
    [11],
  );
  assert.equal(existsSync(directory), false);
});

test("a recently updated closed report never replaces the open report's table or ledger", async () => {
  const closed = {
    number: 6,
    title: ISSUE_TITLE,
    state: "closed",
    updated_at: "2026-10-11T00:00:00Z",
    body: renderTable([], [{ id: 11, at: TONIGHT.toISOString() }]),
  };
  const open = {
    number: 5,
    title: ISSUE_TITLE,
    state: "open",
    updated_at: "2026-10-09T00:00:00Z",
    body: renderTable(
      [tableRow({ name: AT_REST, lastSeen: "2026-10-09" })],
      [{ id: 21, at: TONIGHT.toISOString() }],
    ),
  };
  const github = createFakeGitHub([open, closed]);
  await post(github, []);
  assert.equal(github.written.length, 1);
  assert.equal(github.written[0].path, `/repos/${REPOSITORY}/issues/5`);
  assert.equal(github.written[0].body.state, undefined);
  assert.deepEqual(
    readTable(github.written[0].body.body).map(({ name }) => name),
    [AT_REST],
  );
  assert.deepEqual(
    readCounted(github.written[0].body.body).map(({ id }) => id),
    [21],
  );
  assert.deepEqual(
    github.reads.map((url) => new URL(url).searchParams.get("state")),
    ["open"],
  );
});

test("a failed download exhausting the budget records the stop even on the last run", async () => {
  let elapsed = 0;
  const result = await collectFailedTests({
    github: createFakeRunsApi(ONE_REPORT).github,
    nightReports: [],
    night: { url: RUN_URL, now: TONIGHT },
    ledger: UNCOUNTED,
    deadline: 100,
    readTime: () => elapsed,
    download: async () => {
      elapsed = 100;
      throw new Error("download failed");
    },
  });
  assert.deepEqual(result.counted, []);
  assert.deepEqual(describeCollection(result), {
    complete: false,
    unavailable: [11],
    problem: "collection deadline reached",
  });
});

test("a fully counted last try stays complete when it finishes at or after the deadline", async () => {
  for (const finishedAt of [100, 101]) {
    let elapsed = 0;
    const { download } = createFakeDownloads({ 11: RETRY_PASSED_REPORT });
    const result = await collectFailedTests({
      github: createFakeRunsApi(ONE_REPORT).github,
      nightReports: [],
      night: { url: RUN_URL, now: TONIGHT },
      ledger: UNCOUNTED,
      deadline: 100,
      readTime: () => elapsed,
      download: async (run) => {
        const directory = await download(run);
        elapsed = finishedAt;
        return directory;
      },
    });
    assert.deepEqual(
      result.counted.map(({ id }) => id),
      [11],
    );
    assert.deepEqual(describeCollection(result), { complete: true, unavailable: [] });
  }
});

test("an empty final listing finishing at the deadline leaves collection complete", async () => {
  let elapsed = 0;
  const result = await collectFailedTests({
    github: async () => {
      elapsed = 100;
      return { artifacts: [] };
    },
    nightReports: [],
    night: { url: RUN_URL, now: TONIGHT },
    ledger: UNCOUNTED,
    deadline: 100,
    readTime: () => elapsed,
    download: async () => {
      throw new Error("An empty listing must download nothing");
    },
  });
  assert.deepEqual(result.counted, []);
  assert.deepEqual(describeCollection(result), { complete: true, unavailable: [] });
});

test("closed history uses the newest created report despite comments on older reports", async () => {
  /** @param {number} id @param {string} lastSuccess */
  const renderClosedBody = (id, lastSuccess) =>
    renderTable([], [{ id, at: TONIGHT.toISOString() }], {
      complete: true,
      unavailable: [],
      checkedAt: lastSuccess,
      lastSuccess,
    });
  const github = createFakeGitHub([
    {
      number: 5,
      title: ISSUE_TITLE,
      state: "closed",
      created_at: "2026-10-08T00:00:00Z",
      updated_at: "2026-10-11T00:00:00Z",
      body: renderClosedBody(11, "2026-10-08T00:00:00Z"),
    },
    {
      number: 6,
      title: ISSUE_TITLE,
      state: "closed",
      created_at: "2026-10-09T00:00:00Z",
      updated_at: "2026-10-09T00:00:00Z",
      body: renderClosedBody(21, TONIGHT.toISOString()),
    },
  ]);
  await postReport({
    repository: REPOSITORY,
    failed: [],
    collection: { complete: false, unavailable: [99] },
    runUrl: RUN_URL,
    now: NEXT_NIGHT,
    fetchImpl: github.fetchImpl,
    env: { GH_TOKEN: "token" },
  });
  assert.equal(github.written[0].path, `/repos/${REPOSITORY}/issues/6`);
  assert.deepEqual(
    readCounted(github.written[0].body.body).map(({ id }) => id),
    [21],
  );
  assert.equal(readSweep(github.written[0].body.body).lastSuccess, TONIGHT.toISOString());
});
