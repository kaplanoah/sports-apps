import test from "node:test";
import { createHmac } from "node:crypto";
import assert from "node:assert/strict";
import { createAppWorker } from "../shared/worker/app-worker.js";
import { ANDROID_AGENT, IPAD_AGENT, IPHONE_AGENT } from "./browser/devices.mjs";

const answerNothing = () => new Response(null, { status: 500 });
const storeAnswers = async () => ({ feeds: {} });
const refuseStore = async () => {
  throw new Error("The store answered 500");
};
const RELEASE = {
  version: "1.2.3",
  commit: "abc1234",
  builtAt: "2026-10-01T20:00:00Z",
  label: null,
};

/** @param {Record<string, { contentType: string, text?: string }>} pageFiles */
const createPageWorker = (pageFiles) =>
  createAppWorker({
    name: "mlb",
    pageFiles,
    forwardToStore: answerNothing,
    readStoreHealth: storeAnswers,
  });

/** @param {Record<string, { contentType: string, text?: string }>} pageFiles */
const requestRobots = (pageFiles) =>
  createPageWorker(pageFiles).fetch(new Request("https://worker.example/robots.txt"), {});

test("robots.txt names the commit the Worker was built from, and none when the build named none", async () => {
  const built = await requestRobots({
    "version.json": { contentType: "application/json", text: JSON.stringify(RELEASE) },
  });
  assert.equal(built.headers.get("x-release-commit"), "abc1234");
  assert.equal(await built.text(), "User-agent: *\nDisallow: /\n");

  const unnamed = await requestRobots({});
  assert.equal(unnamed.headers.get("x-release-commit"), null);
});

test("health answers without the key, saying whether the store answers and which release this is", async () => {
  const pageFiles = {
    "version.json": { contentType: "application/json", text: JSON.stringify(RELEASE) },
  };
  const env = { APP_KEY: "key", STORE: "the store" };

  const healthy = await createPageWorker(pageFiles).fetch(
    new Request("https://worker.example/health"),
    env,
  );
  assert.equal(healthy.status, 200);
  assert.deepEqual(await healthy.json(), {
    ok: true,
    release: "abc1234",
    store: "ok",
    feeds: {},
  });
  assert.equal(healthy.headers.get("x-robots-tag"), "noindex, nofollow");

  const unhealthy = await createAppWorker({
    name: "mlb",
    pageFiles,
    forwardToStore: answerNothing,
    readStoreHealth: refuseStore,
  }).fetch(new Request("https://worker.example/health"), env);
  assert.equal(unhealthy.status, 503);
  assert.deepEqual(await unhealthy.json(), { ok: false, release: "abc1234", store: "no answer" });
});

/**
 * @param {ReturnType<typeof createPageWorker>} worker
 * @param {string} path
 */
const requestPageFile = (worker, path) =>
  worker.fetch(new Request(`https://worker.example/key/${path}`), { APP_KEY: "key" });

test("a release's own folder serves its files for good, and another release's folder serves nothing", async () => {
  const worker = createPageWorker({
    "version.json": { contentType: "application/json", text: JSON.stringify(RELEASE) },
    "styles.css": { contentType: "text/css; charset=utf-8", text: "body {}" },
  });

  const pinned = await requestPageFile(worker, "release/abc1234/styles.css");
  assert.equal(pinned.status, 200);
  assert.equal(await pinned.text(), "body {}");
  assert.equal(pinned.headers.get("cache-control"), "public, max-age=31536000, immutable");

  const unpinned = await requestPageFile(worker, "styles.css");
  assert.equal(await unpinned.text(), "body {}");
  assert.equal(unpinned.headers.get("cache-control"), "no-cache");

  const otherRelease = await requestPageFile(worker, "release/def5678/styles.css");
  assert.equal(otherRelease.status, 404);
  assert.equal(otherRelease.headers.get("cache-control"), "no-cache");
});

test("another release's version file names that release, so a page still running it reloads", async () => {
  const worker = createPageWorker({
    "version.json": { contentType: "application/json", text: JSON.stringify(RELEASE) },
  });

  const replaced = await requestPageFile(worker, "release/def5678/version.json");
  assert.equal(replaced.status, 200);
  assert.deepEqual(await replaced.json(), {
    version: null,
    commit: "def5678",
    builtAt: null,
    label: null,
  });
  assert.equal(replaced.headers.get("cache-control"), "no-store");

  const own = await requestPageFile(worker, "release/abc1234/version.json");
  assert.deepEqual(await own.json(), RELEASE);
});

test("a Worker built without a release has no release folder", async () => {
  const worker = createPageWorker({
    "styles.css": { contentType: "text/css; charset=utf-8", text: "body {}" },
  });

  assert.equal((await requestPageFile(worker, "release/abc1234/styles.css")).status, 404);
});

const PAGE_FILES = {
  "index.html": { contentType: "text/html", text: "the app" },
  "gate.html": { contentType: "text/html", text: "the gate" },
  "styles.css": { contentType: "text/css", text: "body {}" },
};

const answerOk = () => new Response("data");

function createLockedWorker() {
  return createAppWorker({
    name: "mlb",
    pageFiles: PAGE_FILES,
    forwardToStore: answerOk,
    readStoreHealth: storeAnswers,
    reads: { "/box-score": answerOk },
  });
}

const LOCKED_ENV = { APP_KEY: "key", ACCESS_CODE: "fast break", ACCESS_SIGNING_KEY: "signing" };

/**
 * @param {string} path under the page's key
 * @param {{ method?: string, cookie?: string, body?: unknown, env?: object, origin?: string }} [options]
 */
function requestLocked(
  path,
  { method = "GET", cookie, body, env = LOCKED_ENV, origin = "https://worker.example" } = {},
) {
  const headers = { origin, "cf-connecting-ip": "203.0.113.7", ...(cookie && { cookie }) };
  const init = { method, headers, ...(body !== undefined && { body: JSON.stringify(body) }) };
  return createLockedWorker().fetch(new Request(`${origin}/key${path}`, init), env);
}

const readCookie = (response) => response.headers.get("set-cookie")?.split(";")[0] ?? null;

async function signIn(env = LOCKED_ENV) {
  const response = await requestLocked("/access", {
    method: "POST",
    body: { code: "FASTBREAK" },
    env,
  });
  return readCookie(response);
}

test("an app's own read gets the Worker's bindings, so it can read the store", async () => {
  /** @type {any[]} */
  const handed = [];
  const worker = createAppWorker({
    name: "mlb",
    pageFiles: PAGE_FILES,
    forwardToStore: answerNothing,
    readStoreHealth: storeAnswers,
    reads: {
      "/roster": (url, env) => {
        handed.push([url.searchParams.get("team"), env.STORE]);
        return answerOk();
      },
    },
  });
  const env = { APP_KEY: "key", STORE: "the store" };

  const response = await worker.fetch(
    new Request("https://worker.example/key/roster?team=NYL"),
    env,
  );

  assert.equal(await response.text(), "data");
  assert.deepEqual(handed, [["NYL", "the store"]]);
});

const DATA_PATHS = ["/box-score", "/store/seasons/2026", "/watch", "/push/key", "/record-id"];

test("a page's ask for a record's ID goes to the store, as the store names it", async () => {
  /** @type {string[]} */
  const forwarded = [];
  const worker = createAppWorker({
    name: "wnba",
    pageFiles: PAGE_FILES,
    forwardToStore: (request, env, storePath) => {
      forwarded.push(`${storePath}${new URL(request.url).search}`);
      return answerOk();
    },
    readStoreHealth: storeAnswers,
  });

  const response = await worker.fetch(
    new Request("https://worker.example/key/record-id?type=game&id=1022600001"),
    { APP_KEY: "key" },
  );

  assert.equal(response.status, 200);
  assert.deepEqual(forwarded, ["/record-id?type=game&id=1022600001"]);
});

test("without an access code, the page and its data open as they always have", async () => {
  const env = { APP_KEY: "key" };
  const page = await requestLocked("/", { env });
  assert.equal(await page.text(), "the app");
  assert.equal(page.headers.get("set-cookie"), null);
  for (const path of DATA_PATHS) assert.equal((await requestLocked(path, { env })).status, 200);
  assert.equal((await requestLocked("/access", { env })).status, 404);
});

test("until the code is sent, the page's address shows the gate and its data stays locked", async () => {
  for (const path of ["/", "/index.html"]) {
    const gate = await requestLocked(path);
    assert.equal(gate.status, 200);
    assert.equal(await gate.text(), "the gate");
    assert.equal(gate.headers.get("cache-control"), "no-store");
  }
  assert.equal(await (await requestLocked("/styles.css")).text(), "body {}");
  for (const path of DATA_PATHS) {
    const locked = await requestLocked(path);
    assert.equal(locked.status, 401, path);
    assert.equal((await locked.json()).error.code, "access_required");
  }
  assert.deepEqual(await (await requestLocked("/access")).json(), { isChanged: false });
});

test("the page's address in its release's folder shows the gate too, until the code is sent", async () => {
  const worker = createAppWorker({
    name: "mlb",
    pageFiles: {
      ...PAGE_FILES,
      "version.json": { contentType: "application/json", text: JSON.stringify(RELEASE) },
    },
    forwardToStore: answerOk,
    readStoreHealth: storeAnswers,
  });
  const request = () =>
    new Request("https://worker.example/key/release/abc1234/index.html", {
      headers: { "cf-connecting-ip": "203.0.113.7" },
    });

  const gate = await worker.fetch(request(), LOCKED_ENV);
  assert.equal(await gate.text(), "the gate");
  assert.equal(gate.headers.get("cache-control"), "no-store");
  const open = await worker.fetch(request(), { APP_KEY: "key" });
  assert.equal(await open.text(), "the app");
});

test("the Worker has no route of its own that reads the league for the page", async () => {
  assert.equal((await requestLocked("/snapshot", { env: { APP_KEY: "key" } })).status, 404);
});

test("the right code, however it's typed, signs the phone in with a cookie for the page", async () => {
  for (const code of ["FASTBREAK", "fast-break", " Fast Break "]) {
    const response = await requestLocked("/access", { method: "POST", body: { code } });
    assert.equal(response.status, 204, code);
    const attributes = response.headers.get("set-cookie").split("; ");
    assert.match(attributes[0], /^access=[\w-]{43}$/);
    assert.deepEqual(attributes.slice(1), [
      "Path=/key/",
      `Max-Age=${400 * 24 * 60 * 60}`,
      "HttpOnly",
      "SameSite=Lax",
      "Secure",
    ]);
  }
  const cookie = await signIn();
  const page = await requestLocked("/", { cookie });
  assert.equal(await page.text(), "the app");
  assert.equal(readCookie(page), cookie);
  for (const path of DATA_PATHS) assert.equal((await requestLocked(path, { cookie })).status, 200);
});

test("a wrong code, or none, signs nothing in", async () => {
  const wrong = await requestLocked("/access", { method: "POST", body: { code: "layup" } });
  assert.equal(wrong.status, 401);
  assert.equal((await wrong.json()).error.code, "wrong_code");
  assert.equal(wrong.headers.get("set-cookie"), null);

  const empty = await requestLocked("/access", { method: "POST", body: {} });
  assert.equal(empty.status, 400);
  assert.equal((await requestLocked("/", { cookie: "access=made-up" })).status, 200);
  assert.equal((await requestLocked("/box-score", { cookie: "access=made-up" })).status, 401);
});

test("a new code signs every phone out, and the gate can say so", async () => {
  const cookie = await signIn();
  const env = { ...LOCKED_ENV, ACCESS_CODE: "LAYUP" };
  assert.equal(await (await requestLocked("/", { cookie, env })).text(), "the gate");
  assert.equal((await requestLocked("/box-score", { cookie, env })).status, 401);
  assert.deepEqual(await (await requestLocked("/access", { cookie, env })).json(), {
    isChanged: true,
  });
});

test("a cookie anyone with the link could make from its key and a guessed code opens nothing", async () => {
  const guessed = createHmac("sha256", "key").update("FASTBREAK").digest("base64url");
  const cookie = `access=${guessed}`;
  assert.equal(await (await requestLocked("/", { cookie })).text(), "the gate");
  assert.equal((await requestLocked("/box-score", { cookie })).status, 401);
});

test("a code without a key to sign with keeps the page locked and signs no one in", async () => {
  const env = { APP_KEY: "key", ACCESS_CODE: "fast break" };
  const response = await requestLocked("/access", {
    method: "POST",
    body: { code: "FASTBREAK" },
    env,
  });
  assert.equal(response.status, 503);
  assert.equal(response.headers.get("set-cookie"), null);
  assert.equal(await (await requestLocked("/", { env })).text(), "the gate");
});

test("too many tries from one address are turned away, even with the right code", async () => {
  const keys = [];
  const env = {
    ...LOCKED_ENV,
    ACCESS_LIMIT: { limit: async ({ key }) => (keys.push(key), { success: false }) },
  };
  const response = await requestLocked("/access", {
    method: "POST",
    body: { code: "FASTBREAK" },
    env,
  });
  assert.equal(response.status, 429);
  assert.equal((await response.json()).error.code, "too_many_tries");
  assert.equal(response.headers.get("set-cookie"), null);
  assert.deepEqual(keys, ["code worker.example 203.0.113.7"]);
});

/** @param {any[]} written */
const createDailyOpens = (written) => ({ writeDataPoint: (point) => written.push(point) });

test("a phone signed in under the key counts with the app's name and the key address's host, and nothing about the phone", async () => {
  const written = [];
  const env = { ...LOCKED_ENV, DAILY_OPENS: createDailyOpens(written) };
  const cookie = await signIn(env);
  const worker = createLockedWorker();
  const response = await worker.fetch(
    new Request("https://worker.example/key/count?team=NYM", {
      method: "POST",
      headers: {
        origin: "https://worker.example",
        cookie,
        "cf-connecting-ip": "203.0.113.7",
        "user-agent": IPHONE_AGENT,
        referer: "https://worker.example/key/",
      },
      body: "anything",
    }),
    env,
  );
  assert.equal(response.status, 204);
  assert.deepEqual(written, [{ indexes: ["mlb"], blobs: ["worker.example"] }]);
});

test("a count answers only a POST, and only from a phone signed in", async () => {
  const written = [];
  const env = { ...LOCKED_ENV, DAILY_OPENS: createDailyOpens(written) };
  const locked = await requestLocked("/count", { method: "POST", env });
  assert.equal(locked.status, 401);
  const cookie = await signIn(env);
  for (const method of ["GET", "PUT", "DELETE"]) {
    const response = await requestLocked("/count", { method, cookie, env });
    assert.equal(response.status, 405, method);
    assert.equal(response.headers.get("allow"), "POST");
  }
  assert.deepEqual(written, []);
});

test("a Worker without the dataset, as on beta, takes a count and writes nothing", async () => {
  const response = await requestLocked("/count", { method: "POST", env: { APP_KEY: "key" } });
  assert.equal(response.status, 204);
});

test("too many counts from one address are turned away apart from the code's tries", async () => {
  const keys = [];
  const written = [];
  const env = {
    APP_KEY: "key",
    ACCESS_LIMIT: { limit: async ({ key }) => (keys.push(key), { success: false }) },
    DAILY_OPENS: createDailyOpens(written),
  };
  const response = await requestLocked("/count", { method: "POST", env });
  assert.equal(response.status, 429);
  assert.deepEqual(keys, ["count worker.example 203.0.113.7"]);
  assert.deepEqual(written, []);
});

test("a page served over plain http, as on a laptop, gets a cookie it can keep", async () => {
  const response = await requestLocked("/access", {
    method: "POST",
    body: { code: "FASTBREAK" },
    origin: "http://127.0.0.1:4173",
  });
  assert.ok(!response.headers.get("set-cookie").includes("Secure"));
});

/**
 * @param {string} cookie
 * @param {object} [env]
 */
async function requestHandoff(cookie, env = LOCKED_ENV) {
  const response = await requestLocked("/access/handoff", { method: "POST", cookie, env });
  return response.json();
}

/**
 * @param {string} address
 * @param {object} [env]
 */
const openHandoff = (address, env = LOCKED_ENV) =>
  createLockedWorker().fetch(new Request(address), env);

test("a phone signed in gets a handoff that signs a browser in and opens the page at its own address", async () => {
  const cookie = await signIn();
  const address = new URL((await requestHandoff(cookie)).address);
  assert.equal(`${address.origin}${address.pathname}`, "https://worker.example/key/access/handoff");
  address.searchParams.set("app-theme", "dark");

  const opened = await openHandoff(address.href);
  assert.equal(opened.status, 302);
  assert.equal(opened.headers.get("location"), "https://worker.example/key/?app-theme=dark");
  assert.equal(opened.headers.get("cache-control"), "no-store");
  assert.equal(readCookie(opened), cookie);
  assert.ok(opened.headers.get("set-cookie").includes("Path=/key/"));
  const page = await requestLocked("/", { cookie: readCookie(opened) });
  assert.equal(await page.text(), "the app");
});

test("a handoff is made only for a phone signed in, and only while the page asks for a code", async () => {
  const signedOut = await requestLocked("/access/handoff", { method: "POST" });
  assert.equal(signedOut.status, 401);
  const noCode = await requestLocked("/access/handoff", {
    method: "POST",
    env: { APP_KEY: "key" },
  });
  assert.equal(noCode.status, 404);
  const deleted = await requestLocked("/access/handoff", { method: "DELETE" });
  assert.equal(deleted.status, 405);
  assert.equal(deleted.headers.get("allow"), "GET, POST");
});

/**
 * @param {string} address
 * @param {object} env
 */
async function assertOpensWithoutSigningIn(address, env) {
  const opened = await openHandoff(address, env);
  assert.equal(opened.status, 302, address);
  assert.equal(opened.headers.get("location"), "https://worker.example/key/", address);
  assert.equal(opened.headers.get("set-cookie"), null, address);
}

test("a handoff under an old code, made up, or on a Worker that can't sign one opens the page without signing in", async () => {
  const cookie = await signIn();
  const { address } = await requestHandoff(cookie);
  const signature = cookie.split("=")[1];
  const farOff = Date.parse("2027-01-01T00:00:00Z") / 1000;
  await assertOpensWithoutSigningIn(address, { ...LOCKED_ENV, ACCESS_CODE: "LAYUP" });
  await assertOpensWithoutSigningIn(address, { APP_KEY: "key" });
  await assertOpensWithoutSigningIn(address, { APP_KEY: "key", ACCESS_CODE: "fast break" });
  for (const madeUp of ["?token=made-up", "", `?token=${farOff}.${signature}`])
    await assertOpensWithoutSigningIn(
      `https://worker.example/key/access/handoff${madeUp}`,
      LOCKED_ENV,
    );
});

test("a handoff opens the page signed in for the ten minutes it says it lasts, and only for them", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-10-17T20:00:00Z") });
  const { address, expiresInMs } = await requestHandoff(await signIn());
  assert.equal(expiresInMs, 10 * 60 * 1000);
  t.mock.timers.tick(expiresInMs);
  assert.ok(readCookie(await openHandoff(address)));
  t.mock.timers.tick(1000);
  await assertOpensWithoutSigningIn(address, LOCKED_ENV);
});

const PAGE_HOST = "mlb.sports.example";
const PAGE_HOST_ENV = { ...LOCKED_ENV, PAGE_HOST };

const MOVING_META = '<meta name="moving-to-page-host" content="true">';

test("the Worker writes the move meta before page scripts only under a key with a host and code", async () => {
  const source =
    '<html><meta charset="utf-8"><script src="page-move.js"></script><body>the app</body></html>';
  const worker = createPageWorker({
    "index.html": { contentType: "text/html", text: source },
    "version.json": { contentType: "application/json", text: JSON.stringify(RELEASE) },
  });
  const cookie = await signIn(PAGE_HOST_ENV);
  const request = (host, path, env, headers = {}) =>
    worker.fetch(new Request(`https://${host}${path}`, { headers: { cookie, ...headers } }), env);

  for (const path of ["/key/", "/key/index.html", "/key/release/abc1234/index.html"]) {
    const moving = await request("worker.example", path, PAGE_HOST_ENV);
    const movingBody = await moving.text();
    assert.equal(moving.status, 200);
    assert.ok(movingBody.includes(MOVING_META));
    assert.ok(movingBody.indexOf(MOVING_META) < movingBody.indexOf("<script"));
    assert.equal(moving.headers.get("cache-control"), "no-cache");

    const headers = { "if-none-match": moving.headers.get("etag") };
    assert.equal((await request("worker.example", path, PAGE_HOST_ENV, headers)).status, 304);
    for (const env of [LOCKED_ENV, { APP_KEY: "key", PAGE_HOST }, { APP_KEY: "key" }]) {
      const staying = await request("worker.example", path, env, headers);
      assert.equal(staying.status, 200);
      assert.equal(await staying.text(), source);
      assert.notEqual(staying.headers.get("etag"), moving.headers.get("etag"));
    }
    const atPageHost = await request(PAGE_HOST, path.slice("/key".length), PAGE_HOST_ENV);
    assert.equal(atPageHost.status, 200);
    assert.equal(await atPageHost.text(), source);
  }
});

test("without a page host a Worker keeps the page under its key and offers no move handoff", async () => {
  const cookie = await signIn();
  const page = await requestLocked("/", { cookie });
  assert.equal(page.status, 200);
  assert.equal(await page.text(), "the app");
  assert.equal(page.headers.get("location"), null);
  await assertNoMoveRoute(await requestLocked("/access/move", { method: "POST", cookie }));
});

/**
 * @param {string} path at the page's own address, with no key
 * @param {{ method?: string, cookie?: string, body?: unknown, env?: object }} [options]
 */
function requestAtPageHost(path, { method = "GET", cookie, body, env = PAGE_HOST_ENV } = {}) {
  const headers = {
    origin: `https://${PAGE_HOST}`,
    "cf-connecting-ip": "203.0.113.7",
    ...(cookie && { cookie }),
  };
  const init = { method, headers, ...(body !== undefined && { body: JSON.stringify(body) }) };
  return createLockedWorker().fetch(new Request(`https://${PAGE_HOST}${path}`, init), env);
}

test("at the page's own address, the page and its data answer without the key, behind the code", async () => {
  assert.equal(await (await requestAtPageHost("/")).text(), "the gate");
  for (const path of DATA_PATHS) assert.equal((await requestAtPageHost(path)).status, 401, path);

  const signedIn = await requestAtPageHost("/access", {
    method: "POST",
    body: { code: "FASTBREAK" },
  });
  assert.equal(signedIn.status, 204);
  assert.equal(signedIn.headers.get("set-cookie").split("; ")[1], "Path=/");
  const cookie = readCookie(signedIn);
  const page = await requestAtPageHost("/", { cookie });
  assert.equal(await page.text(), "the app");
  assert.equal(page.headers.get("set-cookie").split("; ")[1], "Path=/");
  for (const path of DATA_PATHS)
    assert.equal((await requestAtPageHost(path, { cookie })).status, 200, path);
});

test("at the page's own address, a count holds the app's name and that address's host", async () => {
  const written = [];
  const env = { ...PAGE_HOST_ENV, DAILY_OPENS: createDailyOpens(written) };
  const signedIn = await requestAtPageHost("/access", {
    method: "POST",
    body: { code: "FASTBREAK" },
    env,
  });
  const cookie = readCookie(signedIn);
  const response = await requestAtPageHost("/count", { method: "POST", cookie, env });
  assert.equal(response.status, 204);
  assert.deepEqual(written, [{ indexes: ["mlb"], blobs: [PAGE_HOST] }]);
});

test("at the page's own address, a handoff opens the page there", async () => {
  const signedIn = await requestAtPageHost("/access", {
    method: "POST",
    body: { code: "FASTBREAK" },
  });
  const cookie = readCookie(signedIn);
  const handoff = await requestAtPageHost("/access/handoff", { method: "POST", cookie });
  const address = (await handoff.json()).address;
  assert.ok(address.startsWith(`https://${PAGE_HOST}/access/handoff?token=`));
  const opened = await openHandoff(address, PAGE_HOST_ENV);
  assert.equal(opened.headers.get("location"), `https://${PAGE_HOST}/`);
  assert.equal(opened.headers.get("set-cookie").split("; ")[1], "Path=/");
});

test("the page's own address answers nothing while the Worker has no code", async () => {
  const env = { APP_KEY: "key", PAGE_HOST };
  for (const path of ["/", "/index.html", "/styles.css", "/access", ...DATA_PATHS])
    assert.equal((await requestAtPageHost(path, { env })).status, 404, path);
});

test("with an address of its own, the page still answers under its key, and only there on the Worker's address", async () => {
  assert.equal((await requestLocked("/", { env: PAGE_HOST_ENV })).status, 301);
  const cookie = await signIn(PAGE_HOST_ENV);
  const page = await requestLocked("/", { cookie, env: PAGE_HOST_ENV });
  assert.equal(await page.text(), "the app");
  assert.equal(page.headers.get("set-cookie").split("; ")[1], "Path=/key/");

  const keyless = await createLockedWorker().fetch(
    new Request("https://worker.example/"),
    PAGE_HOST_ENV,
  );
  assert.equal(keyless.status, 404);
  assert.equal((await requestAtPageHost("/key/", { cookie })).status, 404);
});

/**
 * @param {string} path under the page's key, on a Worker moving the page to its own address
 * @param {{ method?: string, cookie?: string, env?: object }} [options]
 */
const requestMoving = (path, { env = PAGE_HOST_ENV, ...options } = {}) =>
  requestLocked(path, { ...options, env });

test("a key that's moving gives a phone signed in under it a handoff at the page's own address, which signs it in there", async () => {
  const cookie = await signIn(PAGE_HOST_ENV);
  const handoff = await requestMoving("/access/move", { method: "POST", cookie });
  assert.equal(handoff.status, 200);
  const address = new URL((await handoff.json()).address);
  assert.equal(`${address.origin}${address.pathname}`, `https://${PAGE_HOST}/access/handoff`);
  address.searchParams.set("app-theme", "dark");

  const opened = await openHandoff(address.href, PAGE_HOST_ENV);
  assert.equal(opened.status, 302);
  assert.equal(opened.headers.get("location"), `https://${PAGE_HOST}/?app-theme=dark`);
  assert.equal(opened.headers.get("set-cookie").split("; ")[1], "Path=/");
  const page = await requestAtPageHost("/", { cookie: readCookie(opened) });
  assert.equal(await page.text(), "the app");
});

// Where the key isn't moving, the move's path is no route, and a POST to it meets the page's
// files, which answer only a GET.
/** @param {Response} response */
async function assertNoMoveRoute(response) {
  assert.equal(response.status, 405);
  assert.equal(await response.text(), "GET only.\n");
}

test("a move's handoff is made only by a POST from a phone signed in, and only while the key is moving to an address that asks for a code", async () => {
  const cookie = await signIn(PAGE_HOST_ENV);
  assert.equal((await requestMoving("/access/move", { method: "POST" })).status, 401);
  const read = await requestMoving("/access/move", { cookie });
  assert.equal(read.status, 405);
  assert.equal((await read.json()).error.message, "POST only.");
  assert.equal(read.headers.get("allow"), "POST");
  await assertNoMoveRoute(
    await requestMoving("/access/move", { method: "POST", cookie, env: LOCKED_ENV }),
  );
  await assertNoMoveRoute(
    await requestMoving("/access/move", { method: "POST", env: { APP_KEY: "key", PAGE_HOST } }),
  );
  await assertNoMoveRoute(
    await createLockedWorker().fetch(
      new Request(`https://${PAGE_HOST}/access/move`, {
        method: "POST",
        headers: { cookie, origin: `https://${PAGE_HOST}` },
      }),
      PAGE_HOST_ENV,
    ),
  );
});

test("a key that's moving sends a phone that never signed in to the same page at the page's own address", async () => {
  const moved = await requestMoving("/?theme=dark");
  assert.equal(moved.status, 301);
  assert.equal(moved.headers.get("location"), `https://${PAGE_HOST}/?theme=dark`);
  assert.equal(moved.headers.get("cache-control"), "no-store");
  const index = await requestMoving("/index.html");
  assert.equal(index.headers.get("location"), `https://${PAGE_HOST}/index.html`);
});

test("a key that's moving keeps the page for a phone signed in, the gate for one whose code changed, and its data and files where they were", async () => {
  const cookie = await signIn(PAGE_HOST_ENV);
  assert.equal(await (await requestMoving("/", { cookie })).text(), "the app");
  const changed = await requestMoving("/", {
    cookie,
    env: { ...PAGE_HOST_ENV, ACCESS_CODE: "LAYUP" },
  });
  assert.equal(await changed.text(), "the gate");
  for (const path of DATA_PATHS) assert.equal((await requestMoving(path)).status, 401, path);
  assert.equal(await (await requestMoving("/styles.css")).text(), "body {}");
});

test("a page with no address to move to shows the gate under the key, as the new address does", async () => {
  assert.equal(await (await requestMoving("/", { env: LOCKED_ENV })).text(), "the gate");
  const atPageHost = await createLockedWorker().fetch(
    new Request(`https://${PAGE_HOST}/`),
    PAGE_HOST_ENV,
  );
  assert.equal(await atPageHost.text(), "the gate");
});

const AGENTS = {
  iPhone: IPHONE_AGENT,
  iPad: IPAD_AGENT,
  android: ANDROID_AGENT,
  macChrome:
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36",
};

test("Safari's manifest leaves out start_url, so a Home Screen app opens at the address it was added from, and Chrome's keeps it", async () => {
  const manifest = { name: "WNBA", start_url: "./", scope: "./" };
  const worker = createPageWorker({
    "manifest.webmanifest": {
      contentType: "application/manifest+json",
      text: JSON.stringify(manifest),
    },
  });
  /** @param {string} agent */
  const requestManifest = (agent) =>
    worker.fetch(
      new Request("https://worker.example/key/manifest.webmanifest", {
        headers: { "user-agent": agent },
      }),
      { APP_KEY: "key" },
    );

  const { start_url: _startUrl, ...withoutStartUrl } = manifest;
  for (const agent of [AGENTS.iPhone, AGENTS.iPad])
    assert.deepEqual(await (await requestManifest(agent)).json(), withoutStartUrl);
  for (const agent of [AGENTS.android, AGENTS.macChrome])
    assert.deepEqual(await (await requestManifest(agent)).json(), manifest);
  const safari = await requestManifest(AGENTS.iPhone);
  const chrome = await requestManifest(AGENTS.android);
  assert.notEqual(safari.headers.get("etag"), chrome.headers.get("etag"));
  assert.equal(safari.headers.get("vary"), "user-agent");
});

test("writes and watch reject missing, null, sibling and unrelated origins before doing work", async () => {
  const cookie = await signIn();
  const worker = createLockedWorker();
  for (const origin of [
    undefined,
    "null",
    "https://sibling.worker.example",
    "https://elsewhere.example",
  ]) {
    for (const [path, method] of [
      ["access", "POST"],
      ["access/handoff", "POST"],
      ["access/move", "POST"],
      ["count", "POST"],
      ["contact", "POST"],
      ["push/subscription", "POST"],
      ["push/subscription", "DELETE"],
      ["watch", "GET"],
      ["push/subscription", "OPTIONS"],
    ]) {
      const response = await worker.fetch(
        new Request(`https://worker.example/key/${path}`, {
          method,
          headers: { cookie, ...(origin === undefined ? {} : { origin }) },
        }),
        LOCKED_ENV,
      );
      assert.equal(response.status, 403, `${method} ${path}: ${origin}`);
      assert.equal(response.headers.get("access-control-allow-origin"), null);
    }
  }
  const allowed = await worker.fetch(
    new Request("https://worker.example/key/watch", {
      headers: { cookie, origin: "https://worker.example" },
    }),
    LOCKED_ENV,
  );
  assert.equal(allowed.status, 200);
  assert.equal(
    (
      await worker.fetch(
        new Request("https://worker.example/key/", { headers: { cookie } }),
        LOCKED_ENV,
      )
    ).status,
    200,
  );
  assert.equal(
    (
      await worker.fetch(
        new Request("https://worker.example/key/not-watch/watch", { headers: { cookie } }),
        LOCKED_ENV,
      )
    ).status,
    404,
  );
});

test("security headers cover HTTPS pages, errors, redirects and health without setting HSTS on HTTP", async () => {
  const worker = createLockedWorker();
  for (const path of ["/key/", "/key", "/missing", "/health", "/key/access/handoff"]) {
    const response = await worker.fetch(new Request(`https://worker.example${path}`), LOCKED_ENV);
    assert.equal(response.headers.get("x-frame-options"), "DENY");
    assert.equal(response.headers.get("strict-transport-security"), "max-age=31536000");
  }
  const local = await worker.fetch(new Request("http://localhost/key/"), LOCKED_ENV);
  assert.equal(local.status, 200);
  assert.equal(local.headers.get("strict-transport-security"), null);
});

test("forwarded immutable responses receive headers while WebSocket upgrades retain their socket", async () => {
  const redirect = Response.redirect("https://worker.example/next");
  const upgrade = /** @type {Response} */ (/** @type {unknown} */ ({ status: 101, webSocket: {} }));
  let answer = redirect;
  const worker = createAppWorker({
    name: "mlb",
    pageFiles: {},
    readStoreHealth: storeAnswers,
    forwardToStore: () => answer,
  });
  const request = new Request("https://worker.example/key/watch", {
    headers: { origin: "https://worker.example" },
  });
  const secured = await worker.fetch(request, { APP_KEY: "key" });
  assert.equal(secured.status, 302);
  assert.equal(secured.headers.get("location"), "https://worker.example/next");
  assert.equal(secured.headers.get("x-frame-options"), "DENY");
  assert.equal(redirect.headers.get("x-frame-options"), null);
  answer = upgrade;
  assert.equal(await worker.fetch(request, { APP_KEY: "key" }), upgrade);
});

test("public HTTP requests redirect to HTTPS before page access, without affecting local development", async () => {
  const worker = createLockedWorker();
  for (const path of ["/robots.txt", "/health", "/key/?theme=dark", "/missing"]) {
    const response = await worker.fetch(new Request(`http://worker.example${path}`), LOCKED_ENV);
    assert.equal(response.status, 308);
    assert.equal(response.headers.get("location"), `https://worker.example${path}`);
    assert.equal(response.headers.get("strict-transport-security"), null);
    assert.equal(response.headers.get("set-cookie"), null);
  }
  for (const host of ["localhost", "127.0.0.1", "[::1]"]) {
    const response = await worker.fetch(new Request(`http://${host}/key/`), LOCKED_ENV);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("location"), null);
  }
});
