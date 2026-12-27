import { createDeferred } from "./deferred.js";
import {
  TRANSPORT_SECURITY,
  SECURITY_HEADERS,
  REQUIRED_CSP_DIRECTIVES,
} from "../shared/page/security-headers.js";
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nameServiceBinding } from "../shared/worker/services.js";
import { checkAppPage } from "../worker/check-page.mjs";
import { listApps, listServices } from "../worker/apps.mjs";
import { readRepoFile } from "./repo-files.js";
import { readStepScript } from "./workflow-step.js";

async function loadDeployModule() {
  const module = await import("../worker/deploy.mjs");
  return {
    ...module,
    /** @param {import("../worker/deploy.mjs").WorkerDeploymentOptions & import("../worker/deploy.mjs").ServiceDeploymentOptions} options */
    deploy: (options) =>
      module.deploy({ checkPage: async () => ({ status: "drawn" }), ...options }),
  };
}
const ENV = {
  CLOUDFLARE_ACCOUNT_ID: "acct123",
  CLOUDFLARE_WORKERS_SUBDOMAIN: "example-subdomain",
  MLB_PAGE_URL: "https://mlb-app.example-subdomain.workers.dev/k3y/",
  MLB_BETA_PAGE_URL: "https://mlb-app-beta.example-subdomain.workers.dev/k3y/",
  WNBA_PAGE_URL: "https://wnba-app.example-subdomain.workers.dev/k3y/",
  WNBA_BETA_PAGE_URL: "https://wnba-app-beta.example-subdomain.workers.dev/k3y/",
  ACCESS_CODE: "LAYUP",
};

const API = "https://api.cloudflare.com/client/v4";
const WORKER_URL = "https://mlb-app.example-subdomain.workers.dev/";
const ROBOTS_URL = `${WORKER_URL}robots.txt`;
const LIVE_VERSIONS = [{ version_id: "v-live", percentage: 100 }];
const LIVE_DEPLOYMENTS = [
  { created_on: "2026-09-24T10:00:00Z", versions: [{ version_id: "v-older", percentage: 100 }] },
  { created_on: "2026-09-25T10:00:00Z", versions: LIVE_VERSIONS },
];
const LIVE_COMMIT = "1".repeat(40);
const NEW_COMMIT = "2".repeat(40);
// The Worker names the commit it was built from, as the build writes it: in short form.
const answerRobotsFrom = (commit) => () =>
  new Response("User-agent: *\nDisallow: /\n", {
    headers: { "x-release-commit": commit.slice(0, 7) },
  });
const ANSWER_ROBOTS = answerRobotsFrom(NEW_COMMIT);
const skipPause = async () => {};

test("production receipts require successful deployment; superseded, failed and beta runs record nothing", async (context) => {
  const { deployCheckedRelease } = await loadDeployModule();
  const folder = mkdtempSync(join(tmpdir(), "deploy-receipt-"));
  context.after(() => rmSync(folder, { recursive: true, force: true }));
  const output = join(folder, "output");
  writeFileSync(output, "");
  const env = { GITHUB_OUTPUT: output };
  const readReceipts = () =>
    readFileSync(output, "utf8")
      .split("\n")
      .filter((line) => line.startsWith("checked-commit="));
  const readWorkerVersion = () => "1.0.0";
  let deployments = 0;
  const release = { channel: "production", commit: NEW_COMMIT, newer: "3".repeat(40) };
  /** @type {typeof import("../worker/deploy.mjs").deployRelease} */
  const deploy = async (workers, options) => {
    deployments += 1;
    workers.forEach((worker) => options?.onCovered?.(worker));
    return true;
  };
  const covered = await deployCheckedRelease(["mlb"], release, {
    env,
    readCiState: async () => "passed",
    deploy,
  });
  assert.equal(covered, true);
  assert.equal(deployments, 0);
  assert.equal(readFileSync(output, "utf8"), "");
  const current = { ...release, newer: null };
  assert.equal(
    await deployCheckedRelease(["mlb"], current, {
      env,
      deploy: async () => false,
      readWorkerVersion,
    }),
    false,
  );
  assert.deepEqual(readReceipts(), []);
  await assert.rejects(
    deployCheckedRelease(["mlb"], current, {
      env,
      deploy: async () => {
        throw new Error("verification failed");
      },
      readWorkerVersion,
    }),
    /verification failed/,
  );
  assert.deepEqual(readReceipts(), []);
  assert.equal(
    await deployCheckedRelease(
      ["mlb"],
      { ...current, channel: "beta" },
      { env, deploy, readWorkerVersion },
    ),
    true,
  );
  assert.deepEqual(readReceipts(), []);
  assert.equal(
    await deployCheckedRelease(["mlb"], current, {
      env,
      deploy,
      requiredWorkers: ["mlb"],
      readWorkerVersion,
    }),
    true,
  );
  assert.deepEqual(readReceipts(), [`checked-commit=${NEW_COMMIT}`]);
});

test("each run that deploys writes every Worker's result and version, failed or not, on both channels", async (context) => {
  const { deployCheckedRelease } = await loadDeployModule();
  const folder = mkdtempSync(join(tmpdir(), "deploy-results-"));
  context.after(() => rmSync(folder, { recursive: true, force: true }));
  const output = join(folder, "output");
  const readResults = () =>
    readFileSync(output, "utf8")
      .split("\n")
      .filter((line) => line.startsWith("worker-results="))
      .map((line) => JSON.parse(line.slice("worker-results=".length)));
  /** @type {typeof import("../worker/deploy.mjs").deployRelease} */
  const deploy = async (workers, options) => {
    options?.onChecked?.("mlb");
    options?.onChecked?.("accounts");
    options?.onFailed?.(
      "accounts",
      "The service didn't answer, so the earlier version is live again.",
    );
    return false;
  };
  for (const channel of ["production", "beta"]) {
    writeFileSync(output, "");
    const isDeployed = await deployCheckedRelease(
      ["mlb", "wnba"],
      { channel, commit: NEW_COMMIT, newer: null },
      {
        env: { GITHUB_OUTPUT: output },
        deploy,
        readCheckedCommit: async () => null,
        readWorkerVersion: (worker) => `${worker}-version`,
      },
    );
    assert.equal(isDeployed, false);
    assert.deepEqual(readResults(), [
      [
        { worker: "mlb", version: "mlb-version", result: "checked" },
        { worker: "wnba", version: "wnba-version", result: "unchanged" },
        {
          worker: "accounts",
          version: "accounts-version",
          result: "failed",
          detail: "The service didn't answer, so the earlier version is live again.",
        },
      ],
    ]);
  }
});

test("a run that deploys nothing writes each unchanged service that answered apart from the Workers it checked", async (context) => {
  const { deployCheckedRelease } = await loadDeployModule();
  const folder = mkdtempSync(join(tmpdir(), "deploy-answered-"));
  context.after(() => rmSync(folder, { recursive: true, force: true }));
  const output = join(folder, "output");
  writeFileSync(output, "");
  await deployCheckedRelease(
    ["accounts", "mlb"],
    { channel: "production", commit: NEW_COMMIT, newer: null },
    {
      env: { GITHUB_OUTPUT: output },
      deploy: async (workers, options) => {
        options?.onAnswered?.("accounts");
        return true;
      },
      readCheckedCommit: async () => null,
      readWorkerVersion: () => "1.0.0",
    },
  );
  const line = readFileSync(output, "utf8")
    .split("\n")
    .find((text) => text.startsWith("worker-results="));
  assert.deepEqual(JSON.parse(line.slice("worker-results=".length)), [
    { worker: "accounts", version: "1.0.0", result: "answered" },
    { worker: "mlb", version: "1.0.0", result: "unchanged" },
  ]);
});

test("a checked or answered service's health check, when it says more than ok, reaches its result, masked", async (context) => {
  const { deployCheckedRelease } = await loadDeployModule();
  const folder = mkdtempSync(join(tmpdir(), "deploy-health-"));
  context.after(() => rmSync(folder, { recursive: true, force: true }));
  const output = join(folder, "output");
  writeFileSync(output, "");
  await deployCheckedRelease(
    ["accounts", "email"],
    { channel: "production", commit: NEW_COMMIT, newer: null },
    {
      env: { GITHUB_OUTPUT: output, CLOUDFLARE_WORKERS_SUBDOMAIN: "example-subdomain" },
      deploy: async (workers, options) => {
        options?.onChecked?.("email", "health check: skipped, no app reaches email yet");
        options?.onAnswered?.(
          "accounts",
          "health check: ok, but mlb.example-subdomain.workers.dev waits",
        );
        return true;
      },
      readCheckedCommit: async () => null,
      readWorkerVersion: () => "1.0.0",
    },
  );
  const line = readFileSync(output, "utf8")
    .split("\n")
    .find((text) => text.startsWith("worker-results="));
  assert.deepEqual(JSON.parse(line.slice("worker-results=".length)), [
    {
      worker: "accounts",
      version: "1.0.0",
      result: "answered",
      detail: "health check: ok, but mlb.<subdomain>.workers.dev waits",
    },
    {
      worker: "email",
      version: "1.0.0",
      result: "checked",
      detail: "health check: skipped, no app reaches email yet",
    },
  ]);
});

test("a failure the run hands its comment names none of the channel's secrets, whole or in part", async (context) => {
  const { deployCheckedRelease } = await loadDeployModule();
  const folder = mkdtempSync(join(tmpdir(), "deploy-masks-"));
  context.after(() => rmSync(folder, { recursive: true, force: true }));
  const output = join(folder, "output");
  const account = "7".repeat(32);
  const host = "mlb-beta.example-subdomain.workers.dev";
  const message = [
    `https://${host}/k3y/ drew nothing`,
    `then ${host} refused`,
    "the key k3y on its own",
    "the code s3cret-code",
    `account ${account}`,
    "wnba.example-subdomain.workers.dev answered 500",
  ].join("; ");
  for (const channel of ["production", "beta"]) {
    writeFileSync(output, "");
    await deployCheckedRelease(
      ["mlb"],
      { channel, commit: NEW_COMMIT, newer: null },
      {
        env: {
          GITHUB_OUTPUT: output,
          CLOUDFLARE_ACCOUNT_ID: account,
          CLOUDFLARE_WORKERS_SUBDOMAIN: "example-subdomain",
          ACCESS_CODE: "s3cret-code",
          [channel === "beta" ? "MLB_BETA_PAGE_URL" : "MLB_PAGE_URL"]: `https://${host}/k3y`,
        },
        deploy: async (workers, options) => {
          options?.onFailed?.("mlb", message);
          return false;
        },
        readCheckedCommit: async () => null,
        readWorkerVersion: () => "2.40.1",
      },
    );
    const line = readFileSync(output, "utf8")
      .split("\n")
      .find((text) => text.startsWith("worker-results="));
    const [result] = JSON.parse(line.slice("worker-results=".length));
    assert.equal(
      result.detail,
      [
        "<page>/ drew nothing",
        "then <worker> refused",
        "the key <key> on its own",
        "the code <access code>",
        "account <account>",
        "wnba.<subdomain>.workers.dev answered 500",
      ].join("; "),
    );
  }
});

test("deployRelease reports each Worker it checked, each service that answered, and each one that failed", async () => {
  const { deployRelease } = await loadDeployModule();
  const checked = [];
  const answered = [];
  const failed = [];
  const isDeployed = await deployRelease(["mlb", "wnba"], {
    buildWorkerImpl: async () => "",
    deployWorkerImpl: async ({ worker, onChecked, onAnswered, isCheckOnly }) => {
      if (isCheckOnly) return null;
      if (worker === "wnba") throw new Error("The Worker didn't answer as the new version");
      onChecked?.("health check: ok, but a Contact report waits");
      onAnswered?.();
      return worker;
    },
    onChecked: (worker, health) => checked.push({ worker, health }),
    onAnswered: (worker) => answered.push(worker),
    onFailed: (worker, message) => failed.push({ worker, message }),
    logError: () => {},
  });
  assert.equal(isDeployed, false);
  assert.deepEqual(checked, [
    { worker: "mlb", health: "health check: ok, but a Contact report waits" },
  ]);
  assert.deepEqual(answered, ["mlb"]);
  assert.deepEqual(failed, [
    { worker: "wnba", message: "The Worker didn't answer as the new version" },
  ]);
});

/**
 * @param {{ refuse?: string, isNew?: boolean, answerWorker?: () => Response, refuseRollback?: boolean, migrationTag?: string, liveCommit?: string, secrets?: object[], olderBindings?: object[] | null, deployments?: object[] }} [options]
 */
function createFakeCloudflare({
  refuse,
  isNew = false,
  answerWorker = ANSWER_ROBOTS,
  refuseRollback = false,
  migrationTag,
  liveCommit,
  secrets = [{ name: "STORE_KEY", type: "secret_text" }],
  olderBindings = [],
  deployments = LIVE_DEPLOYMENTS,
} = {}) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    if (!url.startsWith(API)) return answerWorker();
    const isDeployments = url.endsWith("/deployments");
    // A token limited to its channel's Workers is refused the account's workers.dev subdomain.
    const isRefused =
      url.endsWith("/workers/subdomain") ||
      (refuse && url.includes(refuse)) ||
      (refuseRollback && isDeployments && init.method === "POST");
    if (isRefused) {
      return new Response(
        JSON.stringify({
          success: false,
          errors: [{ code: 10000, message: "Authentication error" }],
        }),
        { status: 403 },
      );
    }
    if (isNew && isDeployments && init.method === "GET") {
      return new Response(
        JSON.stringify({
          success: false,
          errors: [{ code: 10007, message: "This Worker does not exist on your account." }],
        }),
        { status: 404 },
      );
    }
    let result = {};
    if (url.endsWith("/workers/scripts"))
      result = isNew ? [] : [{ id: "mlb-app", migration_tag: migrationTag }];
    if (url.endsWith("/secrets")) result = secrets;
    if (isDeployments && init.method === "GET") result = { deployments };
    if (url.endsWith("/versions/v-live"))
      result = {
        id: "v-live",
        annotations: liveCommit ? { "workers/message": liveCommit } : {},
        resources: { bindings: [] },
      };
    if (url.endsWith("/versions/v-older"))
      result = { id: "v-older", resources: { bindings: olderBindings } };
    return new Response(JSON.stringify({ success: true, result }));
  };
  return { fetchImpl, calls };
}

const describeCalls = (calls) =>
  calls.map((request) => `${request.init.method} ${request.url.replace(API, "")}`);

test("the name, compatibility date, and store class come from wrangler.toml", async () => {
  const { loadWorkerConfig, readWorkerConfig } = await loadDeployModule();
  assert.deepEqual(loadWorkerConfig("mlb"), {
    name: "mlb-app",
    compatibilityDate: "2026-09-01",
    storeClass: "SeasonStore",
  });
  assert.throws(() => readWorkerConfig('name = "x"'), /compatibility_date/);
});

test("the beta channel's Worker is named by its environment, with the top level's date", async () => {
  const { loadWorkerConfig, readWorkerConfig } = await loadDeployModule();
  for (const app of listApps())
    assert.deepEqual(loadWorkerConfig(app, "beta"), {
      name: `${app}-app-beta`,
      compatibilityDate: "2026-09-01",
      storeClass: "SeasonStore",
    });
  const toml =
    'name = "x"\ncompatibility_date = "2026-09-01"\n\n[[durable_objects.bindings]]\nclass_name = "Store"\n';
  assert.deepEqual(readWorkerConfig(toml), {
    name: "x",
    compatibilityDate: "2026-09-01",
    storeClass: "Store",
  });
  assert.deepEqual(readWorkerConfig('name = "x"\ncompatibility_date = "2026-09-01"\n'), {
    name: "x",
    compatibilityDate: "2026-09-01",
    storeClass: null,
  });
  assert.throws(() => readWorkerConfig(toml, "beta"), /\[env\.beta\] with a name/);
  assert.throws(() => readWorkerConfig(toml, "staging"), /no channel named staging/);
});

// Cloudflare refuses an upload with a binding to a product the account hasn't turned on, so each
// deploy fails until its owner turns it on in the dashboard.
const PRODUCTS_TURNED_ON = new Set([
  "analytics_engine",
  "durable_object_namespace",
  "ratelimit",
  "service",
  "version_metadata",
]);

test("every Worker binds only Cloudflare products the account has turned on", async () => {
  const { listBindings } = await loadDeployModule();
  const workers = [
    ...listApps().map((app) => ({ isPageless: false, storeClass: "SeasonStore", worker: app })),
    ...listServices().map((service) => ({
      isPageless: true,
      storeClass: "Store",
      worker: service,
    })),
  ];
  for (const { worker, ...options } of workers)
    for (const channel of ["production", "beta"])
      for (const { type } of listBindings({ ...options, channel }))
        assert.ok(
          PRODUCTS_TURNED_ON.has(type),
          `${worker} on ${channel} binds ${type}. Ask the owner to turn it on in the Cloudflare dashboard before this merges, then add it to PRODUCTS_TURNED_ON.`,
        );
});

test("a beta deploy uploads to the beta Worker, with the same bindings", async () => {
  const { deploy } = await loadDeployModule();
  const cloudflare = createFakeCloudflare({ isNew: true });
  const url = await deploy({
    worker: "mlb",
    channel: "beta",
    fetchImpl: cloudflare.fetchImpl,
    env: ENV,
    script: "export default {}",
    commit: NEW_COMMIT,
    log: () => {},
    pause: skipPause,
  });
  assert.equal(url, "https://mlb-app-beta.example-subdomain.workers.dev/");
  const apiCalls = describeCalls(cloudflare.calls).filter((call) => call.includes("/scripts/"));
  assert.ok(
    apiCalls.every((call) => call.includes("/scripts/mlb-app-beta")),
    apiCalls.join("\n"),
  );
  const upload = cloudflare.calls.find((call) => call.init.method === "PUT");
  const metadata = JSON.parse(await upload.init.body.get("metadata").text());
  assert.deepEqual(
    metadata.bindings.map((binding) => binding.name),
    ["STORE", "ACCESS_LIMIT", "ACCOUNTS", "CLAUDE", "EMAIL", "STORE_KEY"],
  );
  assert.deepEqual(metadata.bindings[2], {
    type: "service",
    name: "ACCOUNTS",
    service: "accounts-beta",
  });
  assert.deepEqual(metadata.migrations.new_tag, "v1");
});

test("upload, route, and the Worker URL", async () => {
  const { deploy } = await loadDeployModule();
  const cloudflare = createFakeCloudflare();
  const url = await deploy({
    worker: "mlb",
    fetchImpl: cloudflare.fetchImpl,
    env: ENV,
    script: "export default {}",
    commit: NEW_COMMIT,
    log: () => {},
    pause: skipPause,
  });
  assert.equal(url, WORKER_URL);
  assert.deepEqual(describeCalls(cloudflare.calls), [
    "GET /accounts/acct123/workers/scripts/mlb-app/deployments",
    "GET /accounts/acct123/workers/scripts/mlb-app/versions/v-live",
    "GET /accounts/acct123/workers/scripts",
    "GET /accounts/acct123/workers/scripts/mlb-app/secrets",
    "PUT /accounts/acct123/workers/scripts/mlb-app",
    "POST /accounts/acct123/workers/scripts/mlb-app/subdomain",
    `GET ${ROBOTS_URL}`,
  ]);

  const apiCalls = cloudflare.calls.filter((request) => request.url.startsWith(API));
  assert.ok(apiCalls.every((request) => request.init.signal instanceof AbortSignal));

  const form = cloudflare.calls[4].init.body;
  const metadata = JSON.parse(await form.get("metadata").text());
  assert.deepEqual(metadata, {
    main_module: "worker.mjs",
    compatibility_date: "2026-09-01",
    observability: { enabled: true, traces: { enabled: true } },
    bindings: [
      { type: "durable_object_namespace", name: "STORE", class_name: "SeasonStore" },
      {
        type: "ratelimit",
        name: "ACCESS_LIMIT",
        namespace_id: "2701",
        simple: { limit: 10, period: 60 },
      },
      { type: "analytics_engine", name: "DAILY_OPENS", dataset: "daily_opens" },
      { type: "service", name: "ACCOUNTS", service: "accounts" },
      { type: "service", name: "CLAUDE", service: "claude" },
      { type: "service", name: "EMAIL", service: "email" },
    ],
    keep_bindings: ["secret_text"],
    annotations: { "workers/message": NEW_COMMIT, "workers/tag": NEW_COMMIT.slice(0, 7) },
    migrations: { new_tag: "v1", steps: [{ new_sqlite_classes: ["SeasonStore"] }] },
  });
  const file = form.get("worker.mjs");
  assert.equal(file.type, "application/javascript+module");
  assert.equal(await file.text(), "export default {}");
  assert.deepEqual(JSON.parse(cloudflare.calls[5].init.body), {
    enabled: true,
    previews_enabled: false,
  });
});

/** @param {{ isNew?: boolean, secrets?: object[], liveCommit?: string }} cloudflareState @param {string} [worker] */
async function deployForStoreKey(cloudflareState, worker = "mlb") {
  const { deploy } = await loadDeployModule();
  const cloudflare = createFakeCloudflare(cloudflareState);
  const lines = [];
  await deploy({
    worker,
    fetchImpl: cloudflare.fetchImpl,
    env: ENV,
    script: "export default {}",
    commit: NEW_COMMIT,
    log: (line) => lines.push(line),
    pause: skipPause,
    findChanges: () => null,
    isEarlier: () => false,
    deferServiceCheck: () => {},
  });
  const upload = cloudflare.calls.find((call) => call.init.method === "PUT");
  const metadata = JSON.parse(await upload.init.body.get("metadata").text());
  assert.deepEqual(metadata.keep_bindings, ["secret_text"]);
  return { key: metadata.bindings.find(({ name }) => name === "STORE_KEY"), lines };
}

test("a Worker that never had a key, whose store keeps private records, gets its own random key once, never logged", async () => {
  const made = [];
  for (const worker of ["mlb", "wnba", "email"])
    for (const state of [
      { isNew: true },
      { secrets: [] },
      { secrets: [], liveCommit: LIVE_COMMIT },
    ]) {
      const { key, lines } = await deployForStoreKey(state, worker);
      assert.equal(key.type, "secret_text");
      assert.equal(Buffer.from(key.text, "base64url").length, 32);
      assert.ok(!lines.some((line) => line.includes(key.text)));
      made.push(key.text);
    }
  assert.equal(new Set(made).size, made.length);
  assert.equal((await deployForStoreKey({})).key, undefined, "a key it has is kept");
  assert.equal((await deployForStoreKey({ secrets: [] }, "accounts")).key, undefined);
});

test("a live Worker that lost its key, or may have, gets no other, and nothing is uploaded", async () => {
  const { deploy } = await loadDeployModule();
  const hadKey = [{ name: "STORE_KEY", type: "secret_text" }];
  const fullPage = Array.from({ length: 10 }, () => LIVE_DEPLOYMENTS[0]);
  for (const { liveCommit, olderBindings, deployments, problem } of [
    { liveCommit: LIVE_COMMIT, olderBindings: hadKey, problem: /has lost its STORE_KEY/ },
    { liveCommit: undefined, olderBindings: hadKey, problem: /has lost its STORE_KEY/ },
    { liveCommit: LIVE_COMMIT, olderBindings: null, problem: /didn't list a version's bindings/ },
    {
      liveCommit: LIVE_COMMIT,
      deployments: fullPage,
      problem: /too many deployments to tell.*README/,
    },
  ]) {
    const cloudflare = createFakeCloudflare({
      secrets: [],
      liveCommit,
      olderBindings,
      deployments,
    });
    const deploying = deploy({
      worker: "mlb",
      fetchImpl: cloudflare.fetchImpl,
      env: ENV,
      script: "",
      findChanges: () => null,
      isEarlier: () => false,
      log: () => {},
      pause: skipPause,
    });
    await assert.rejects(deploying, problem);
    assert.ok(!cloudflare.calls.some((call) => call.init.method === "PUT"));
  }
});

test("a deploy that can't tell whether a live Worker has its key uploads nothing", async () => {
  const { deploy } = await loadDeployModule();
  for (const answer of [
    () => new Response(null, { status: 404 }),
    () => new Response("not JSON"),
    () => Response.json({ success: true }),
  ]) {
    const cloudflare = createFakeCloudflare();
    const fetchImpl = async (url, init) =>
      url.endsWith("/secrets") ? answer() : cloudflare.fetchImpl(url, init);
    await assert.rejects(
      deploy({ worker: "mlb", fetchImpl, env: ENV, script: "", log: () => {}, pause: skipPause }),
      /secrets/,
    );
    assert.ok(!cloudflare.calls.some((call) => call.init.method === "PUT"));
  }
});

test("nothing is uploaded when nothing the Worker runs changed since the live version", async () => {
  const { deploy } = await loadDeployModule();
  const cloudflare = createFakeCloudflare({ liveCommit: LIVE_COMMIT });
  const asked = [];
  const lines = [];
  const url = await deploy({
    worker: "mlb",
    fetchImpl: cloudflare.fetchImpl,
    env: ENV,
    script: "",
    commit: NEW_COMMIT,
    findChanges: (since) => {
      asked.push(since);
      return ["README.md", "apps/mlb/tests/store.test.js"];
    },
    log: (line) => lines.push(line),
    pause: skipPause,
  });
  assert.equal(url, null);
  assert.deepEqual(asked, [LIVE_COMMIT]);
  assert.ok(!describeCalls(cloudflare.calls).some((call) => call.startsWith("PUT ")));
  assert.match(lines.at(-1), /Nothing the Worker runs changed since the live version/);
});

test("every change since the live version counts, not just the last merge's", async () => {
  const { deploy } = await loadDeployModule();
  const cloudflare = createFakeCloudflare({ liveCommit: LIVE_COMMIT });
  const url = await deploy({
    worker: "mlb",
    fetchImpl: cloudflare.fetchImpl,
    env: ENV,
    script: "",
    commit: NEW_COMMIT,
    findChanges: () => ["apps/mlb/worker/src/store.js", "README.md"],
    log: () => {},
    pause: skipPause,
  });
  assert.equal(url, WORKER_URL);
  assert.ok(
    describeCalls(cloudflare.calls).includes("PUT /accounts/acct123/workers/scripts/mlb-app"),
  );
});

test("a live version with no recorded commit, or changes that can't be listed, deploy", async () => {
  const { deploy } = await loadDeployModule();
  /** @param {string | undefined} liveCommit @param {string[] | null} changes */
  const deployWith = (liveCommit, changes) =>
    deploy({
      worker: "mlb",
      fetchImpl: createFakeCloudflare({ liveCommit }).fetchImpl,
      env: ENV,
      script: "",
      commit: NEW_COMMIT,
      findChanges: () => changes,
      log: () => {},
      pause: skipPause,
    });
  assert.equal(await deployWith(undefined, []), WORKER_URL);
  assert.equal(await deployWith(LIVE_COMMIT, null), WORKER_URL);
});

test("a migration already applied isn't sent again", async () => {
  const { deploy, listPendingMigrations } = await loadDeployModule();
  assert.equal(listPendingMigrations("v1", "SeasonStore"), null);
  assert.deepEqual(listPendingMigrations(undefined, "EmailOutbox"), {
    old_tag: undefined,
    new_tag: "v1",
    steps: [{ new_sqlite_classes: ["EmailOutbox"] }],
  });
  assert.deepEqual(listPendingMigrations(undefined, "SeasonStore"), {
    old_tag: undefined,
    new_tag: "v1",
    steps: [{ new_sqlite_classes: ["SeasonStore"] }],
  });

  const cloudflare = createFakeCloudflare({ migrationTag: "v1" });
  await deploy({
    worker: "mlb",
    fetchImpl: cloudflare.fetchImpl,
    env: ENV,
    script: "",
    log: () => {},
    pause: skipPause,
  });
  const metadata = JSON.parse(await cloudflare.calls[4].init.body.get("metadata").text());
  assert.equal(metadata.migrations, undefined);
});

test("each app's wrangler.toml declares the same bindings and migrations", async () => {
  const { listMigrations } = await loadDeployModule();
  for (const app of listApps()) {
    const toml = readRepoFile(`apps/${app}/worker/wrangler.toml`);
    assert.match(
      toml,
      /\[\[durable_objects\.bindings\]\]\nname = "STORE"\nclass_name = "SeasonStore"/,
    );
    assert.match(
      toml,
      /\[\[ratelimits\]\]\nname = "ACCESS_LIMIT"\nnamespace_id = "2701"\n\n\[ratelimits\.simple\]\nlimit = 10\nperiod = 60/,
    );
    assert.match(
      toml,
      /\[\[env\.beta\.durable_objects\.bindings\]\]\nname = "STORE"\nclass_name = "SeasonStore"/,
    );
    assert.match(
      toml,
      /\[\[env\.beta\.ratelimits\]\]\nname = "ACCESS_LIMIT"\nnamespace_id = "2701"\n\n\[env\.beta\.ratelimits\.simple\]\nlimit = 10\nperiod = 60/,
    );
    assert.match(
      toml,
      /\[\[analytics_engine_datasets\]\]\nbinding = "DAILY_OPENS"\ndataset = "daily_opens"/,
    );
    assert.doesNotMatch(toml, /env\.beta\.analytics_engine_datasets/);
    for (const { tag, new_sqlite_classes: classes } of listMigrations("SeasonStore")) {
      const declared = `[[migrations]]\ntag = "${tag}"\nnew_sqlite_classes = ${JSON.stringify(classes)}`;
      assert.ok(toml.includes(declared), declared);
    }
    for (const service of listServices()) {
      const binding = nameServiceBinding(service);
      for (const [table, name] of [
        ["services", service],
        ["env.beta.services", `${service}-beta`],
      ]) {
        const declared = `[[${table}]]\nbinding = "${binding}"\nservice = "${name}"`;
        assert.ok(toml.includes(declared), declared);
      }
    }
  }
});

test("each service's wrangler.toml declares the bindings and migrations the deploy does", async () => {
  const { listMigrations } = await loadDeployModule();
  for (const service of listServices()) {
    const toml = readRepoFile(`services/${service}/worker/wrangler.toml`);
    const className = toml.match(/^class_name = "(\w+)"/m)?.[1];
    assert.match(toml.split("[env.beta]")[0], /^workers_dev = false\n/m);
    for (const prefix of ["", "env.beta."]) {
      if (className)
        assert.ok(
          toml.includes(
            `[[${prefix}durable_objects.bindings]]\nname = "STORE"\nclass_name = "${className}"`,
          ),
          `${service} ${prefix}STORE`,
        );
      assert.ok(
        toml.includes(`[${prefix}version_metadata]\nbinding = "VERSION"`),
        `${service} ${prefix}VERSION`,
      );
    }
    assert.match(toml, /\[env\.beta\]\nname = "[\w-]+-beta"\nworkers_dev = false/);
    if (!className) assert.doesNotMatch(toml, /durable_objects|migrations/, service);
    for (const { tag, new_sqlite_classes: classes } of className ? listMigrations(className) : []) {
      const declared = `[[migrations]]\ntag = "${tag}"\nnew_sqlite_classes = ${JSON.stringify(classes)}`;
      assert.ok(toml.includes(declared), declared);
    }
  }
});

test("a token is sent only when one is in the environment", async () => {
  const { deploy } = await loadDeployModule();
  // In a cloud session the proxy adds the token; the script must not send its own.
  const proxied = createFakeCloudflare();
  await deploy({
    worker: "mlb",
    fetchImpl: proxied.fetchImpl,
    env: ENV,
    script: "",
    log: () => {},
    pause: skipPause,
  });
  assert.ok(proxied.calls.every((request) => !request.init.headers?.authorization));

  const local = createFakeCloudflare();
  await deploy({
    worker: "mlb",
    fetchImpl: local.fetchImpl,
    env: { ...ENV, CLOUDFLARE_API_TOKEN: "t0k" },
    script: "",
    log: () => {},
    pause: skipPause,
  });
  const [workerCheck, ...cloudflareCalls] = local.calls.toReversed();
  assert.ok(
    cloudflareCalls.every((request) => request.init.headers.authorization === "Bearer t0k"),
  );
  assert.equal(workerCheck.url, ROBOTS_URL);
  assert.equal(workerCheck.init.headers, undefined, "the token stays with Cloudflare");
});

test("a refusal names the step and Cloudflare's reason; no account ID is caught first", async () => {
  const { deploy } = await loadDeployModule();
  const cloudflare = createFakeCloudflare({ refuse: "/scripts/mlb-app/subdomain" });
  await assert.rejects(
    deploy({
      worker: "mlb",
      fetchImpl: cloudflare.fetchImpl,
      env: ENV,
      script: "",
      log: () => {},
      pause: skipPause,
    }),
    /workers\.dev route failed: 10000: Authentication error/,
  );
  await assert.rejects(
    deploy({
      worker: "mlb",
      fetchImpl: cloudflare.fetchImpl,
      env: {},
      script: "",
      log: () => {},
      pause: skipPause,
    }),
    /CLOUDFLARE_ACCOUNT_ID/,
  );
});

test("the workers.dev subdomain comes from its secret, checked before anything is sent", async () => {
  const { deploy } = await loadDeployModule();
  const cloudflare = createFakeCloudflare();
  const missing = /Set CLOUDFLARE_WORKERS_SUBDOMAIN/;
  const tooMuch = /just the part before \.workers\.dev/;
  for (const { subdomain, reason } of [
    { subdomain: undefined, reason: missing },
    { subdomain: "", reason: missing },
    { subdomain: "example-subdomain.workers.dev", reason: tooMuch },
    { subdomain: "https://example-subdomain", reason: tooMuch },
  ]) {
    const failure = await deploy({
      worker: "mlb",
      fetchImpl: cloudflare.fetchImpl,
      env: { ...ENV, CLOUDFLARE_WORKERS_SUBDOMAIN: subdomain },
      script: "",
      log: () => {},
      pause: skipPause,
    }).catch((error) => error);
    assert.match(failure.message, reason);
    assert.doesNotMatch(failure.message, /example-subdomain/);
  }
  assert.deepEqual(cloudflare.calls, []);
});

test("the deploy step passes each Cloudflare secret the deploy reads", () => {
  const workflow = readRepoFile(".github/workflows/deploy.yml");
  for (const secret of [
    "CLOUDFLARE_API_TOKEN",
    "CLOUDFLARE_ACCOUNT_ID",
    "CLOUDFLARE_WORKERS_SUBDOMAIN",
  ])
    assert.ok(workflow.includes(`${secret}: \${{ secrets.${secret} }}`), secret);
});

test("a refusal that isn't Cloudflare's shows its status, server, and raw body", async () => {
  const { deploy } = await loadDeployModule();
  const refuseAsProxy = async () =>
    new Response("Forbidden by policy\n", { status: 403, headers: { server: "envoy" } });
  await assert.rejects(
    deploy({
      worker: "mlb",
      fetchImpl: refuseAsProxy,
      env: ENV,
      script: "",
      log: () => {},
      pause: skipPause,
    }),
    /^Error: live version failed: HTTP 403 \(server: envoy\): Forbidden by policy$/,
  );
  const answerEmpty = async () => new Response("", { status: 502 });
  await assert.rejects(
    deploy({
      worker: "mlb",
      fetchImpl: answerEmpty,
      env: ENV,
      script: "",
      log: () => {},
      pause: skipPause,
    }),
    /^Error: live version failed: HTTP 502$/,
  );
});

test("a request that carried no token says why, unless the script sent one itself", async () => {
  const { deploy } = await loadDeployModule();
  const refuseWithoutToken = async () =>
    new Response(
      JSON.stringify({
        success: false,
        errors: [
          { code: 9106, message: "Missing X-Auth-Key, X-Auth-Email or Authorization headers" },
        ],
      }),
      { status: 400 },
    );
  await assert.rejects(
    deploy({
      worker: "mlb",
      fetchImpl: refuseWithoutToken,
      env: ENV,
      script: "",
      log: () => {},
      pause: skipPause,
    }),
    (/** @type {Error} */ error) =>
      /live version failed: 9106/.test(error.message) &&
      /No token reached Cloudflare/.test(error.message) &&
      /NODE_USE_ENV_PROXY=1/.test(error.message),
  );
  await assert.rejects(
    deploy({
      worker: "mlb",
      fetchImpl: refuseWithoutToken,
      env: { ...ENV, CLOUDFLARE_API_TOKEN: "t0k" },
      script: "",
      log: () => {},
      pause: skipPause,
    }),
    (/** @type {Error} */ error) =>
      /live version failed: 9106/.test(error.message) && !/No token reached/.test(error.message),
  );
  const cloudflare = createFakeCloudflare({ refuse: "/scripts/mlb-app" });
  await assert.rejects(
    deploy({
      worker: "mlb",
      fetchImpl: cloudflare.fetchImpl,
      env: ENV,
      script: "",
      log: () => {},
      pause: skipPause,
    }),
    (/** @type {Error} */ error) =>
      /Authentication error/.test(error.message) && !/No token reached/.test(error.message),
  );
});

test("a first deploy has no live version to look up", async () => {
  const { deploy } = await loadDeployModule();
  const cloudflare = createFakeCloudflare({ isNew: true });
  const url = await deploy({
    worker: "mlb",
    fetchImpl: cloudflare.fetchImpl,
    env: ENV,
    script: "",
    log: () => {},
    pause: skipPause,
  });
  assert.equal(url, WORKER_URL);
});

test("an app's deploy reports its check only once its Worker and page answer", async () => {
  const { deploy } = await loadDeployModule();
  let checks = 0;
  const countCheck = () => {
    checks += 1;
  };
  await deploy({
    worker: "mlb",
    fetchImpl: createFakeCloudflare().fetchImpl,
    env: ENV,
    script: "",
    log: () => {},
    pause: skipPause,
    onChecked: countCheck,
  });
  assert.equal(checks, 1);
  const silent = createFakeCloudflare({ answerWorker: () => new Response("", { status: 500 }) });
  await assert.rejects(
    deploy({
      worker: "mlb",
      fetchImpl: silent.fetchImpl,
      env: ENV,
      script: "",
      log: () => {},
      pause: skipPause,
      onChecked: countCheck,
    }),
    /the earlier version is live again/,
  );
  assert.equal(checks, 1);
});

test("the log and errors never show the Worker's address", async () => {
  const { deploy } = await loadDeployModule();
  const lines = [];
  const logLine = (line) => lines.push(line);
  await deploy({
    worker: "mlb",
    fetchImpl: createFakeCloudflare().fetchImpl,
    env: ENV,
    script: "",
    log: logLine,
    pause: skipPause,
  });
  const silent = createFakeCloudflare({ answerWorker: () => new Response("", { status: 500 }) });
  const failure = await deploy({
    worker: "mlb",
    fetchImpl: silent.fetchImpl,
    env: ENV,
    script: "",
    log: logLine,
    pause: skipPause,
  }).catch((error) => error);
  lines.push(failure.message);
  assert.ok(lines.includes("worker check: ok"));
  assert.match(failure.message, /the earlier version is live again/);
  assert.deepEqual(
    lines.filter((line) => line.includes("example-subdomain")),
    [],
  );
});

test("a Worker that doesn't answer puts the live version back", async () => {
  const { deploy } = await loadDeployModule();
  const cloudflare = createFakeCloudflare({
    answerWorker: () => new Response("Worker threw exception", { status: 500 }),
  });
  await assert.rejects(
    deploy({
      worker: "mlb",
      fetchImpl: cloudflare.fetchImpl,
      env: ENV,
      script: "",
      log: () => {},
      pause: skipPause,
    }),
    /didn't answer as the new version, so the earlier version is live again/,
  );
  const calls = describeCalls(cloudflare.calls);
  assert.equal(calls.filter((call) => call === `GET ${ROBOTS_URL}`).length, 12);
  assert.equal(calls.at(-1), "POST /accounts/acct123/workers/scripts/mlb-app/deployments");
  assert.deepEqual(JSON.parse(cloudflare.calls.at(-1).init.body), {
    strategy: "percentage",
    versions: LIVE_VERSIONS,
  });
});

test("a Worker still answering as the version before isn't the new one, and is put back", async () => {
  const { deploy } = await loadDeployModule();
  const deployWhileAnswering = (answerWorker) =>
    deploy({
      worker: "mlb",
      fetchImpl: createFakeCloudflare({ liveCommit: LIVE_COMMIT, answerWorker }).fetchImpl,
      env: ENV,
      script: "",
      commit: NEW_COMMIT,
      findChanges: () => ["apps/mlb/page/js/app.js"],
      log: () => {},
      pause: skipPause,
    });

  await assert.rejects(
    deployWhileAnswering(answerRobotsFrom(LIVE_COMMIT)),
    /didn't answer as the new version, so the earlier version is live again/,
  );
  let checks = 0;
  const catchingUp = () => (++checks < 3 ? answerRobotsFrom(LIVE_COMMIT) : ANSWER_ROBOTS)();
  assert.equal(await deployWhileAnswering(catchingUp), WORKER_URL);
  assert.equal(checks, 3);
});

test("a new version's page that doesn't draw puts the live version back", async () => {
  const { deploy } = await loadDeployModule();
  const cloudflare = createFakeCloudflare({ liveCommit: LIVE_COMMIT });
  const checked = [];
  await assert.rejects(
    deploy({
      worker: "mlb",
      channel: "beta",
      fetchImpl: cloudflare.fetchImpl,
      env: ENV,
      script: "",
      commit: NEW_COMMIT,
      findChanges: () => ["apps/mlb/page/js/app.js"],
      log: () => {},
      pause: skipPause,
      checkPage: async (options) => {
        checked.push(options);
        return { status: "broken", reason: "the page threw: season is undefined" };
      },
    }),
    /The page didn't draw as the new version: the page threw: season is undefined, so the earlier version is live again/,
  );
  assert.deepEqual(checked, [
    { app: "mlb", channel: "beta", commit: NEW_COMMIT, env: ENV, isAccessCodeRequired: true },
  ]);
  assert.equal(
    describeCalls(cloudflare.calls).at(-1),
    "POST /accounts/acct123/workers/scripts/mlb-app-beta/deployments",
  );
});

test("a thrown page check leaves the upload live but unverified and masks its access details", async () => {
  const { deploy } = await loadDeployModule();
  const cloudflare = createFakeCloudflare({ liveCommit: LIVE_COMMIT });
  const lines = [];
  await assert.rejects(
    deploy({
      worker: "mlb",
      fetchImpl: cloudflare.fetchImpl,
      env: ENV,
      script: "",
      commit: NEW_COMMIT,
      findChanges: () => ["apps/mlb/page/js/app.js"],
      log: (line) => lines.push(line),
      pause: skipPause,
      checkPage: (options) =>
        checkAppPage({
          ...options,
          launchBrowser: async () => {
            throw new Error(`Target closed at ${ENV.MLB_PAGE_URL} with ${ENV.ACCESS_CODE}`);
          },
        }),
    }),
    /^Error: The new version is live but unverified: the page check failed: Target closed at <page>\/ with <access code>\.$/,
  );
  assert.ok(
    !describeCalls(cloudflare.calls).some(
      (call) => call.startsWith("POST ") && call.endsWith("/deployments"),
    ),
  );
  assert.ok(!lines.some((line) => /worker check: ok|page check: ok|LAYUP|k3y/.test(line)));
});

/**
 * @param {"context" | "browser"} cleanup
 * @param {"broken response" | "wrong release" | "drawn"} result
 */
function createCleanupFailureBrowser(cleanup, result) {
  const page = {
    on: () => {},
    goto: async () => ({
      ok: () => result !== "broken response",
      status: () => 500,
      headers: () => ({
        ...SECURITY_HEADERS,
        "content-security-policy": Object.values(REQUIRED_CSP_DIRECTIVES).join("; "),
        "strict-transport-security": TRANSPORT_SECURITY,
      }),
    }),
    request: {
      get: async (address) => ({
        status: () => 301,
        headers: () => ({ location: address.replace("http:", "https:") }),
      }),
    },
    url: () => ENV.MLB_PAGE_URL,
    evaluate: async () => 204,
    locator: () => ({
      evaluateAll: async () => [
        `${ENV.MLB_PAGE_URL}release/${(result === "wrong release" ? LIVE_COMMIT : NEW_COMMIT).slice(0, 7)}/js/app.js`,
      ],
    }),
    waitForFunction: async () => {},
  };
  const closed = [];
  const closeResource = async (name) => {
    closed.push(name);
    if (name === cleanup) throw new Error("Target closed during cleanup");
  };
  const context = {
    on: () => {},
    newPage: async () => page,
    close: () => closeResource("context"),
  };
  const browser = {
    isConnected: () => true,
    newContext: async () => context,
    close: () => closeResource("browser"),
  };
  return {
    browser: /** @type {import("@playwright/test").Browser} */ (/** @type {unknown} */ (browser)),
    closed,
  };
}

test("confirmed broken pages and wrong releases still roll back when browser cleanup fails", async () => {
  const { deploy } = await loadDeployModule();
  for (const cleanup of /** @type {const} */ (["context", "browser"])) {
    for (const result of /** @type {const} */ (["broken response", "wrong release"])) {
      const { browser, closed } = createCleanupFailureBrowser(cleanup, result);
      const cloudflare = createFakeCloudflare();
      const lines = [];
      await assert.rejects(
        deploy({
          worker: "mlb",
          fetchImpl: cloudflare.fetchImpl,
          env: ENV,
          script: "",
          commit: NEW_COMMIT,
          log: (line) => lines.push(line),
          pause: skipPause,
          checkPage: (options) =>
            checkAppPage({ ...options, pauseMs: 0, launchBrowser: async () => browser }),
        }),
        /The page didn't draw as the new version: .*so the earlier version is live again/,
      );
      assert.equal(
        describeCalls(cloudflare.calls).at(-1),
        "POST /accounts/acct123/workers/scripts/mlb-app/deployments",
      );
      assert.ok(closed.includes("context"));
      assert.equal(closed.at(-1), "browser");
      assert.ok(!lines.includes("worker check: ok"));
    }
  }
});

test("cleanup failures without a confirmed broken page remain unverified without rollback", async () => {
  const { deploy } = await loadDeployModule();
  for (const cleanup of /** @type {const} */ (["context", "browser"])) {
    const { browser, closed } = createCleanupFailureBrowser(cleanup, "drawn");
    const cloudflare = createFakeCloudflare();
    const lines = [];
    await assert.rejects(
      deploy({
        worker: "mlb",
        fetchImpl: cloudflare.fetchImpl,
        env: ENV,
        script: "",
        commit: NEW_COMMIT,
        log: (line) => lines.push(line),
        pause: skipPause,
        checkPage: (options) => checkAppPage({ ...options, launchBrowser: async () => browser }),
      }),
      /The new version is live but unverified: the page check failed/,
    );
    assert.ok(
      !describeCalls(cloudflare.calls).some(
        (call) => call.startsWith("POST ") && call.endsWith("/deployments"),
      ),
    );
    assert.equal(closed.at(-1), "browser");
    assert.ok(!lines.includes("worker check: ok"));
  }
});

test("a merge whose live version already has it isn't deployed, but a push to beta is", async () => {
  const { deploy } = await loadDeployModule();
  /** @type {string[][]} */
  const asked = [];
  /** @param {string} channel */
  const deployOlder = (channel) => {
    const cloudflare = createFakeCloudflare({ liveCommit: LIVE_COMMIT });
    const lines = [];
    const url = deploy({
      worker: "mlb",
      channel,
      fetchImpl: cloudflare.fetchImpl,
      env: ENV,
      script: "",
      commit: NEW_COMMIT,
      findChanges: () => ["apps/mlb/page/js/app.js"],
      log: (line) => lines.push(line),
      pause: skipPause,
      checkPage: async () => ({ status: "drawn" }),
      isEarlier: (commit, of) => {
        asked.push([commit, of]);
        return true;
      },
    });
    return { url, lines, cloudflare };
  };

  const merge = deployOlder("production");
  assert.equal(await merge.url, null);
  assert.deepEqual(asked, [[NEW_COMMIT, LIVE_COMMIT]]);
  assert.match(
    merge.lines.at(-1),
    /^::notice::The live version is at 1111111, which already has 2222222, so nothing was deployed\.$/,
  );
  assert.ok(!describeCalls(merge.cloudflare.calls).some((call) => call.startsWith("PUT ")));

  const beta = deployOlder("beta");
  assert.equal(await beta.url, "https://mlb-app-beta.example-subdomain.workers.dev/");
  assert.equal(asked.length, 1);
});

test("a merge main has moved past deploys unless CI passed on the newer one, and beta's newer push always covers it", async () => {
  const { decideMovedOn } = await loadDeployModule();
  const release = { commit: LIVE_COMMIT, newer: NEW_COMMIT };
  /** @type {string[]} */
  const asked = [];
  /** @param {"passed" | "not passed" | "unknown"} state */
  const answerCi = (state) => async (/** @type {string} */ commit) => {
    asked.push(commit);
    return state;
  };

  assert.deepEqual(await decideMovedOn({ ...release, channel: "production" }, answerCi("passed")), {
    isCovered: true,
    message:
      "::notice::main has moved on to 2222222, whose deploy covers 1111111, so nothing was deployed.",
  });
  assert.deepEqual(asked, [NEW_COMMIT]);
  assert.deepEqual(
    await decideMovedOn({ ...release, channel: "production" }, answerCi("not passed")),
    {
      isCovered: false,
      message:
        "::notice::main has moved on to 2222222, but CI on main hasn't passed on it, so 1111111 deploys.",
    },
  );
  assert.deepEqual(
    await decideMovedOn({ ...release, channel: "production" }, answerCi("unknown")),
    {
      isCovered: false,
      message:
        "::notice::main has moved on to 2222222, but GitHub couldn't be asked whether CI on main passed on it, so 1111111 deploys.",
    },
  );
  const beta = await decideMovedOn({ ...release, channel: "beta" }, answerCi("not passed"));
  assert.equal(beta.isCovered, true);
  assert.equal(asked.length, 3, "beta asks nothing");
});

test("whether CI on main passed on a commit comes from its newest push run, and is unknown when GitHub can't be asked", async () => {
  const { readMainCiState } = await loadDeployModule();
  const env = { GH_TOKEN: "token", GITHUB_REPOSITORY: "owner/repo" };
  /** @type {string[]} */
  const urls = [];
  /** @param {Response} answer */
  const createFetch = (answer) => async (/** @type {string} */ url) => {
    urls.push(url);
    return answer;
  };
  /** @param {(string | null)[]} conclusions */
  const answerRuns = (conclusions) =>
    Response.json({ workflow_runs: conclusions.map((conclusion) => ({ conclusion })) });

  assert.equal(
    await readMainCiState(NEW_COMMIT, { fetchImpl: createFetch(answerRuns(["success"])), env }),
    "passed",
  );
  assert.deepEqual(urls, [
    `https://api.github.com/repos/owner/repo/actions/workflows/ci.yml/runs?head_sha=${NEW_COMMIT}&event=push&per_page=1`,
  ]);
  for (const answer of [answerRuns(["failure"]), answerRuns([null]), answerRuns([])])
    assert.equal(
      await readMainCiState(NEW_COMMIT, { fetchImpl: createFetch(answer), env }),
      "not passed",
    );
  assert.equal(
    await readMainCiState(NEW_COMMIT, {
      fetchImpl: createFetch(new Response("", { status: 500 })),
      env,
    }),
    "unknown",
  );
  for (const unnamed of [{}, { GH_TOKEN: "token" }, { GITHUB_REPOSITORY: "owner/repo" }])
    assert.equal(
      await readMainCiState(NEW_COMMIT, {
        fetchImpl: createFetch(answerRuns(["success"])),
        env: unnamed,
      }),
      "unknown",
    );
});

test("an authenticated drawing page verifies each app on each channel", async () => {
  const { deploy } = await loadDeployModule();
  for (const worker of listApps()) {
    for (const channel of ["production", "beta"]) {
      const lines = [];
      const url = await deploy({
        worker,
        channel,
        fetchImpl: createFakeCloudflare().fetchImpl,
        env: ENV,
        script: "",
        log: (line) => lines.push(line),
        pause: skipPause,
      });
      assert.equal(
        url,
        `https://${worker}-app${channel === "beta" ? "-beta" : ""}.example-subdomain.workers.dev/`,
      );
      assert.deepEqual(lines.slice(-2), ["page check: ok", "worker check: ok"]);
    }
  }
});

test("missing page URL or code fails after upload, leaving first and existing releases live but unverified", async () => {
  const { deploy } = await loadDeployModule();
  const { nameAccessSecrets } = await import("../worker/check-page.mjs");
  for (const worker of listApps()) {
    for (const channel of ["production", "beta"]) {
      for (const secret of Object.values(nameAccessSecrets(worker, channel))) {
        for (const isNew of [true, false]) {
          const env = { ...ENV, [secret]: "" };
          const cloudflare = createFakeCloudflare({ isNew });
          const lines = [];
          await assert.rejects(
            deploy({
              worker,
              channel,
              fetchImpl: cloudflare.fetchImpl,
              env,
              script: "",
              log: (line) => lines.push(line),
              pause: skipPause,
              checkPage: (options) =>
                checkAppPage({
                  ...options,
                  launchBrowser: async () => {
                    assert.fail(
                      "missing verification secrets must be identified before opening a browser",
                    );
                  },
                }),
            }),
            new RegExp(`The new version is live but unverified: no ${secret} secret`),
          );
          const calls = describeCalls(cloudflare.calls);
          assert.ok(
            calls.some((call) => call.startsWith("PUT ")),
            "the initial upload must still happen",
          );
          assert.ok(
            !calls.some((call) => call.startsWith("POST ") && call.endsWith("/deployments")),
          );
          assert.ok(!lines.some((line) => /worker check: ok|page check: ok/.test(line)));
        }
      }
    }
  }
});

test("unchecked or unauthenticated drawing pages fail verification without rollback", async () => {
  const { deploy } = await loadDeployModule();
  for (const check of [
    { status: "drawn", isOpenWithoutCode: true },
    { status: "unchecked", reason: "the Worker refused the access code" },
    { status: "unchecked", reason: "the Worker had too many tries at the access code" },
  ]) {
    const cloudflare = createFakeCloudflare();
    const lines = [];
    await assert.rejects(
      deploy({
        worker: "mlb",
        fetchImpl: cloudflare.fetchImpl,
        env: ENV,
        script: "",
        log: (line) => lines.push(line),
        pause: skipPause,
        checkPage: async () => /** @type {any} */ (check),
      }),
      new RegExp(
        `The new version is live but unverified: ${check.status === "drawn" ? "the page opened without asking for its access code" : check.reason}`,
      ),
    );
    assert.ok(
      !describeCalls(cloudflare.calls).some(
        (call) => call.startsWith("POST ") && call.endsWith("/deployments"),
      ),
    );
    assert.ok(!lines.some((line) => /worker check: ok|page check: ok/.test(line)));
  }
});

test("each deploy and each watch of the apps opens every app's page with its own secrets", async () => {
  const { nameAccessSecrets } = await import("../worker/check-page.mjs");
  const readWorkflow = (name) => readRepoFile(`.github/workflows/${name}`);
  const listPassed = (workflow, channel) =>
    listApps().flatMap((app) =>
      Object.values(nameAccessSecrets(app, channel)).filter(
        (secret) => !workflow.includes(`${secret}: \${{ secrets.${secret} }}`),
      ),
    );
  for (const channel of ["production", "beta"])
    assert.deepEqual(listPassed(readWorkflow("deploy.yml"), channel), [], channel);
  assert.deepEqual(listPassed(readWorkflow("watch.yml"), "production"), []);
});

test("each workflow passes one access code for every app, never one of an app's own", () => {
  for (const name of ["deploy.yml", "watch.yml"])
    assert.deepEqual(
      readRepoFile(`.github/workflows/${name}`).match(/\w+_ACCESS_CODE(?=:)/g),
      null,
      name,
    );
});

test("a failed check says so when there's nothing to go back to, or going back fails", async () => {
  const { deploy } = await loadDeployModule();
  const answerWorker = () => new Response("", { status: 404 });
  const brandNew = createFakeCloudflare({ isNew: true, answerWorker });
  await assert.rejects(
    deploy({
      worker: "mlb",
      fetchImpl: brandNew.fetchImpl,
      env: ENV,
      script: "",
      log: () => {},
      pause: skipPause,
    }),
    /didn't answer as the new version, and no earlier version exists/,
  );
  assert.ok(
    !describeCalls(brandNew.calls).some((call) =>
      call.startsWith("POST /accounts/acct123/workers/scripts/mlb-app/deployments"),
    ),
  );

  const stuck = createFakeCloudflare({ answerWorker, refuseRollback: true });
  await assert.rejects(
    deploy({
      worker: "mlb",
      fetchImpl: stuck.fetchImpl,
      env: ENV,
      script: "",
      log: () => {},
      pause: skipPause,
    }),
    /the new version is still live: rollback failed: 10000: Authentication error/,
  );
});

test("a first deploy waits minutes for its new address, and a redeploy doesn't", async () => {
  const { deploy } = await loadDeployModule();
  const deployAnsweringOnCheck = (isNew, answeringCheck) => {
    let checks = 0;
    const answerWorker = () =>
      ++checks < answeringCheck ? new Response("", { status: 404 }) : ANSWER_ROBOTS();
    const lines = [];
    const result = deploy({
      worker: "mlb",
      fetchImpl: createFakeCloudflare({ isNew, answerWorker }).fetchImpl,
      env: ENV,
      script: "",
      log: (line) => lines.push(line),
      pause: skipPause,
    });
    return { result, lines };
  };

  const firstDeploy = deployAnsweringOnCheck(true, 60);
  assert.equal(await firstDeploy.result, WORKER_URL);
  assert.ok(firstDeploy.lines.some((line) => /waiting for the new workers.dev address/.test(line)));
  await assert.rejects(
    deployAnsweringOnCheck(true, 61).result,
    /didn't answer as the new version, and no earlier version exists/,
  );

  const redeploy = deployAnsweringOnCheck(false, 13);
  await assert.rejects(
    redeploy.result,
    /didn't answer as the new version, so the earlier version is live again/,
  );
  assert.ok(!redeploy.lines.some((line) => /waiting for the new/.test(line)));
});

test("a step that fails after the upload puts the live version back", async () => {
  const { deploy } = await loadDeployModule();
  const cloudflare = createFakeCloudflare({ refuse: "/mlb-app/subdomain" });
  await assert.rejects(
    deploy({
      worker: "mlb",
      fetchImpl: cloudflare.fetchImpl,
      env: ENV,
      script: "",
      log: () => {},
      pause: skipPause,
    }),
    /workers.dev route failed: 10000: Authentication error, so the earlier version is live again/,
  );
  const calls = describeCalls(cloudflare.calls);
  assert.equal(calls.at(-1), "POST /accounts/acct123/workers/scripts/mlb-app/deployments");
  assert.deepEqual(JSON.parse(cloudflare.calls.at(-1).init.body).versions, LIVE_VERSIONS);
});

function createFakeGit({
  branch = "main",
  dirty = "",
  head = "a".repeat(40),
  origin = "a".repeat(40),
  isBehind = false,
} = {}) {
  const asked = [];
  const answerGitCommand = (args) => {
    asked.push(args.join(" "));
    if (args[0] === "rev-parse" && args[1] === "--abbrev-ref") return branch;
    if (args[0] === "status") return dirty;
    if (args[0] === "fetch") return "";
    if (args[0] === "rev-parse") return args[1] === "HEAD" ? head : origin;
    if (args[0] === "merge-base") {
      if (isBehind) return "";
      throw new Error("not an ancestor");
    }
    throw new Error(`unexpected git ${args.join(" ")}`);
  };
  return { git: answerGitCommand, asked };
}

test("a release is clean and exactly what GitHub has as main, on any branch", async () => {
  const { checkRelease } = await loadDeployModule();
  const cleanMain = createFakeGit();
  const release = { commit: "a".repeat(40), newer: null };
  assert.deepEqual(checkRelease(cleanMain.git), release);
  assert.ok(
    cleanMain.asked.includes("fetch --quiet origin main"),
    "compares against a fresh fetch",
  );
  // A detached checkout reports its branch as HEAD.
  assert.deepEqual(checkRelease(createFakeGit({ branch: "claude/some-branch" }).git), release);
  assert.deepEqual(checkRelease(createFakeGit({ branch: "HEAD" }).git), release);
});

test("a merged commit that main has moved past names the newer main instead", async () => {
  const { checkRelease } = await loadDeployModule();
  const behind = createFakeGit({ branch: "HEAD", head: "b".repeat(40), isBehind: true });
  assert.deepEqual(checkRelease(behind.git), { commit: "b".repeat(40), newer: "a".repeat(40) });
  assert.ok(behind.asked.includes(`merge-base --is-ancestor ${"b".repeat(40)} ${"a".repeat(40)}`));
});

test("anything else is refused, with the reason", async () => {
  const { checkRelease } = await loadDeployModule();
  assert.throws(
    () => checkRelease(createFakeGit({ dirty: " M page/js/snapshot.js" }).git),
    /uncommitted changes/,
  );
  assert.throws(
    () => checkRelease(createFakeGit({ head: "b".repeat(40) }).git),
    /isn't main as GitHub has it/,
  );
  assert.throws(
    () => checkRelease(createFakeGit({ branch: "claude/some-branch", head: "b".repeat(40) }).git),
    /claude\/some-branch at bbbbbbb\) isn't main as GitHub has it \(aaaaaaa\)/,
  );
});

test("a beta release is what GitHub has as beta, and a push beta has since replaced, built on or not, is older", async () => {
  const { checkRelease } = await loadDeployModule();
  const fake = createFakeGit({ branch: "claude/some-branch" });
  assert.deepEqual(checkRelease(fake.git, "beta", ""), { commit: "a".repeat(40), newer: null });
  assert.ok(fake.asked.includes("fetch --quiet origin beta"));
  assert.ok(fake.asked.includes("rev-parse origin/beta"));
  const forcePushedOver = createFakeGit({ branch: "HEAD", head: "b".repeat(40) });
  assert.deepEqual(checkRelease(forcePushedOver.git, "beta", "b".repeat(40)), {
    commit: "b".repeat(40),
    newer: "a".repeat(40),
  });
});

test("a checkout at a commit beta never held isn't a beta release, and sends a session to the steps that claim beta", async () => {
  const { checkRelease } = await loadDeployModule();
  for (const pushedCommit of ["", "c".repeat(40)])
    assert.throws(
      () =>
        checkRelease(
          createFakeGit({ branch: "claude/some-branch", head: "b".repeat(40) }).git,
          "beta",
          pushedCommit,
        ),
      (/** @type {Error} */ error) => {
        assert.match(
          error.message,
          /claude\/some-branch at bbbbbbb\) isn't beta as GitHub has it \(aaaaaaa\)\. Put it on beta by the beta skill's "The beta channel" \(\.agents\/skills\/beta\/SKILL\.md\), which claims beta first, or check out origin\/beta/,
        );
        assert.doesNotMatch(error.message, /git push/);
        return true;
      },
    );
});

test("a push to beta deploys the beta channel, and main still waits for its CI", () => {
  const workflow = readRepoFile(".github/workflows/deploy.yml");
  assert.match(workflow, /push:\n {4}branches: \[main, beta\]/);
  assert.match(
    workflow,
    /CHANNEL: \$\{\{ github\.ref_name == 'beta' && 'beta' \|\| 'production' \}\}/,
  );
  assert.match(workflow, /group: deploy-\$\{\{ github\.ref_name \}\}/);
  // A push to beta runs that branch's own scripts, so it gets beta's environment and token.
  assert.match(
    workflow,
    /environment: \$\{\{ github\.ref_name == 'beta' && 'beta' \|\| 'production' \}\}/,
  );
  assert.match(workflow, /No CLOUDFLARE_API_TOKEN in the \$CHANNEL environment/);
  assert.match(workflow, /if: github\.event_name == 'push' && env\.CHANNEL == 'production'\n/);
});

test("deploy:api runs the tests before it deploys, and sends its calls through any proxy", () => {
  const scripts = JSON.parse(readRepoFile("package.json")).scripts;
  assert.equal(scripts["deploy:api"], "npm test && NODE_USE_ENV_PROXY=1 node worker/deploy.mjs");
});

test("a missing channel token fails the deploy step before invoking the deploy", () => {
  const workflow = readRepoFile(".github/workflows/deploy.yml");
  const laterStep = "      - name: Unrelated later step\n        run: exit 9\n";
  const script = readStepScript(`${workflow}${laterStep}`, "Deploy the Worker");
  for (const channel of ["production", "beta"])
    for (const token of ["", "test-token"]) {
      const result = spawnSync(
        "bash",
        ["-e", "-c", `node() { printf 'DEPLOY CALLED: %s\\n' "$*"; }\n${script}`],
        {
          env: { PATH: process.env.PATH, CHANNEL: channel, CLOUDFLARE_API_TOKEN: token },
          encoding: "utf8",
        },
      );
      assert.equal(result.status, token ? 0 : 1, result.stderr);
      if (token) assert.match(result.stdout, new RegExp(`DEPLOY CALLED:.*--channel ${channel}`));
      else {
        assert.match(
          result.stdout,
          new RegExp(`::error::No CLOUDFLARE_API_TOKEN in the ${channel}`),
        );
        assert.doesNotMatch(result.stdout, /DEPLOY CALLED/);
      }
      assert.doesNotMatch(result.stdout, /test-token/);
    }
});

test("the deploy job runs no package's install scripts or tests while it holds the token", () => {
  const workflow = readRepoFile(".github/workflows/deploy.yml");
  assert.match(workflow, /- run: npm ci --ignore-scripts\n/);
  assert.match(workflow, /\n {10}node worker\/deploy\.mjs --channel "\$CHANNEL"\n/);
  assert.doesNotMatch(workflow, /npm run deploy:api|npm test/);
  assert.match(workflow, /timeout-minutes: \d+/);
});

test("project settings ask before each change to a live Worker but beta's, and deny making it any other way", () => {
  const { permissions } = JSON.parse(readRepoFile(".claude/settings.json"));
  // A message to another of the owner's sessions changes nothing outside them, so a session a
  // session started reports to it without asking. A session opens an issue for a finding or bug it
  // leaves out of a PR in the same turn, which a prompt it can't answer would lose. A session
  // claims beta, and waits in line for it, by adding and taking off one label at a time.
  assert.deepEqual(permissions.allow, [
    "Bash(git push -f origin *:beta)",
    "Bash(gh issue create *)",
    "Bash(gh issue comment *)",
    "Bash(gh issue close *)",
    "Bash(gh workflow run flaky.yml *)",
    "Bash(gh pr list --label beta --state open)",
    "Bash(gh pr list --label beta-wait --state open)",
    "Bash(gh pr edit * --add-label beta)",
    "Bash(gh pr edit * --remove-label beta)",
    "Bash(gh pr edit * --add-label beta-wait)",
    "Bash(gh pr edit * --remove-label beta-wait)",
    "mcp__github__add_issue_comment",
    "mcp__github__issue_write",
    "mcp__claude-code-remote__send_message",
  ]);
  for (const rule of [
    "Bash(npm run deploy)",
    "Bash(npx wrangler *)",
    "Bash(wrangler *)",
    // A branch's name has no spaces, so this keeps the beta push from naming any other branch too.
    "Bash(git push -f origin * *:beta)",
    // Deny extra arguments and a flag in the PR number's place, including an omitted number.
    "Bash(gh pr edit * * --add-label beta)",
    "Bash(gh pr edit * * --remove-label beta)",
    "Bash(gh pr edit * * --add-label beta-wait)",
    "Bash(gh pr edit * * --remove-label beta-wait)",
    "Bash(gh pr edit -* --add-label beta)",
    "Bash(gh pr edit -* --remove-label beta)",
    "Bash(gh pr edit -* --add-label beta-wait)",
    "Bash(gh pr edit -* --remove-label beta-wait)",
  ]) {
    assert.ok(permissions.deny.includes(rule), rule);
  }
  const scripts = Object.entries(JSON.parse(readRepoFile("package.json")).scripts);
  const liveScripts = scripts.flatMap(([name, command]) => {
    const [, file] = command.match(/NODE_USE_ENV_PROXY=1 node (worker\/[\w-]+\.mjs)/) ?? [];
    return file ? [{ name, file }] : [];
  });
  assert.ok(liveScripts.length > 1);
  // An ask rule prompts even in auto mode, so the owner approves each change a session makes.
  for (const { name, file } of liveScripts) {
    for (const rule of [`Bash(node ${file})`, `Bash(node ${file} *)`]) {
      assert.ok(permissions.deny.includes(rule), rule);
    }
    for (const rule of [`Bash(npm run ${name})`, `Bash(npm run ${name} *)`]) {
      assert.ok(permissions.ask.includes(rule), rule);
      assert.ok(!permissions.allow.includes(rule) && !permissions.deny.includes(rule), rule);
    }
  }
});

test(
  "every app deploys at once, and one that fails doesn't hold back the others",
  {
    timeout: 2000,
  },
  async () => {
    const { deployWorkers } = await loadDeployModule();
    const started = [];
    const errors = [];
    const { promise: mlbHeld, resolve: releaseMlb } = createDeferred();
    const isDeployed = await deployWorkers(
      ["mlb", "wnba"],
      async (app) => {
        started.push(app);
        if (app === "mlb") {
          await mlbHeld;
          throw new Error("upload refused");
        }
        releaseMlb();
      },
      { logError: (line) => errors.push(line) },
    );
    assert.deepEqual(started, ["mlb", "wnba"]);
    assert.equal(isDeployed, false);
    assert.deepEqual(errors, ["mlb: upload refused"]);
  },
);

test("a bootstrap rerun verifies its already-live commit after access settings are saved", async () => {
  const { deploy } = await loadDeployModule();
  const first = createFakeCloudflare({ isNew: true });
  await assert.rejects(
    deploy({
      worker: "mlb",
      channel: "beta",
      script: "",
      commit: NEW_COMMIT,
      fetchImpl: first.fetchImpl,
      env: { ...ENV, MLB_BETA_PAGE_URL: "" },
      log: () => {},
      pause: skipPause,
      checkPage: (options) => checkAppPage(options),
    }),
    /live but unverified: no MLB_BETA_PAGE_URL secret/,
  );
  assert.ok(describeCalls(first.calls).some((call) => call.startsWith("PUT ")));
  const rerun = createFakeCloudflare({ liveCommit: NEW_COMMIT });
  const checked = [];
  const lines = [];
  const result = await deploy({
    worker: "mlb",
    channel: "beta",
    script: "",
    commit: NEW_COMMIT,
    fetchImpl: rerun.fetchImpl,
    env: { ...ENV, GITHUB_RUN_ATTEMPT: "2" },
    findChanges: () => [],
    log: (line) => lines.push(line),
    pause: skipPause,
    checkPage: async (options) => {
      checked.push(options);
      return { status: "drawn" };
    },
  });
  assert.equal(result, null);
  assert.equal(checked[0].commit, NEW_COMMIT);
  assert.equal(checked[0].isAccessCodeRequired, true);
  assert.deepEqual(lines.slice(-2), ["page check: ok", "worker check: ok"]);
  assert.ok(!describeCalls(rerun.calls).some((call) => /^(PUT|POST) /.test(call)));
});

test("unchanged verification fails visibly for the wrong release or unavailable access without upload or rollback", async () => {
  const { deploy } = await loadDeployModule();
  for (const failure of ["worker release", "page release", "access code"]) {
    const cloudflare = createFakeCloudflare({
      liveCommit: NEW_COMMIT,
      answerWorker: failure === "worker release" ? answerRobotsFrom(LIVE_COMMIT) : ANSWER_ROBOTS,
    });
    const lines = [];
    await assert.rejects(
      deploy({
        worker: "mlb",
        script: "",
        commit: NEW_COMMIT,
        fetchImpl: cloudflare.fetchImpl,
        env: {
          ...ENV,
          GITHUB_RUN_ATTEMPT: "2",
          ...(failure === "access code" ? { ACCESS_CODE: "" } : {}),
        },
        findChanges: () => [],
        log: (line) => lines.push(line),
        pause: skipPause,
        checkPage: (options) =>
          failure === "access code"
            ? checkAppPage(options)
            : Promise.resolve(
                failure === "page release"
                  ? { status: "broken", reason: "the page is still the version before" }
                  : { status: "drawn" },
              ),
      }),
      failure === "access code"
        ? /The recorded live version is unverified: no ACCESS_CODE secret/
        : /no version was uploaded or rolled back/,
    );
    assert.ok(!describeCalls(cloudflare.calls).some((call) => /^(PUT|POST) /.test(call)));
    assert.ok(!lines.includes("worker check: ok"));
  }
});

test("unchanged recovery requires proven production ancestry and cannot cross a beta force push", async () => {
  const { deploy } = await loadDeployModule();
  for (const channel of ["production", "beta"]) {
    const cloudflare = createFakeCloudflare({ liveCommit: LIVE_COMMIT });
    assert.equal(
      await deploy({
        worker: "mlb",
        channel,
        script: "",
        commit: NEW_COMMIT,
        fetchImpl: cloudflare.fetchImpl,
        env: { ...ENV, GITHUB_RUN_ATTEMPT: "2" },
        findChanges: () => [],
        isEarlier: () => channel === "beta",
        log: () => {},
        pause: skipPause,
        checkPage: async () => {
          assert.fail("an unrelated or unproven live release keeps its skip");
        },
      }),
      null,
    );
    assert.ok(!describeCalls(cloudflare.calls).some((call) => /^(PUT|POST) /.test(call)));
  }
});

test("first automatic and hand attempts do not recheck a commit already live", async () => {
  const { deploy } = await loadDeployModule();
  for (const attempt of [undefined, "1"]) {
    const cloudflare = createFakeCloudflare({ liveCommit: NEW_COMMIT });
    const lines = [];
    assert.equal(
      await deploy({
        worker: "mlb",
        script: "",
        commit: NEW_COMMIT,
        fetchImpl: cloudflare.fetchImpl,
        env: { ...ENV, GITHUB_RUN_ATTEMPT: attempt },
        findChanges: () => [],
        log: (line) => lines.push(line),
        pause: skipPause,
        checkPage: async () => {
          assert.fail("first attempts keep the no-change skip");
        },
      }),
      null,
    );
    assert.ok(!lines.includes("worker check: ok"));
    assert.ok(!describeCalls(cloudflare.calls).some((call) => /^(PUT|POST) /.test(call)));
  }
});
