import test, { after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import worker from "../worker/src/index.js";
import { SeasonStore } from "../worker/src/store.js";
import { identityPolicy } from "../worker/src/identity-policy.js";
import { listMlbRequests } from "../worker/src/adapters/feed-requests.js";
import {
  createIdentityEvidenceRead,
  IDENTITY_EVIDENCE_PATH,
} from "../worker/src/identity-evidence.js";
import { createAccessCookie } from "../../../shared/worker/access-gate.js";
import { nameFeedKey, nameStoredFeedKey } from "../../../shared/worker/feed-keeper.js";
import {
  IDENTITY_AUDIT_VERSION,
  IDENTITY_WORK_PER_RUN,
  IDENTITY_WORK_PER_DAY,
  IDENTITY_WORK_INTERVAL_MS,
  reserveIdentityWork,
  createIdentityBackfill,
} from "../../../shared/worker/identity-backfill.js";
import {
  IDENTITY_BACKFILL_KEY,
  IDENTITY_COVERAGE_KEY,
  IDENTITY_ERROR_PREFIX,
  IDENTITY_WORK_KEY,
  nameIdentityModeKey,
  nameIdentityEntityPrefix,
} from "../../../shared/worker/identity.js";
import { createDurableObjectContext } from "../../../tests/durable-object-context.js";

const originalFetch = globalThis.fetch;
let transportCalls = 0;
globalThis.fetch = async () => {
  transportCalls += 1;
  throw Error("Diagnostic network transport is forbidden");
};
after(() => {
  globalThis.fetch = originalFetch;
});

const fixture = JSON.parse(
  readFileSync(new URL("./fixtures/2026-10-09-season.json", import.meta.url), "utf8"),
);
const game = fixture.responses.seasonGames.dates
  .flatMap((day) => day.games)
  .find((row) => row.gamePk === 849845);
const prefix = nameIdentityEntityPrefix("mlb", "game");

async function createHarness(count = 1) {
  const context = createDurableObjectContext();
  const clock = { now: Date.parse(fixture.now) };
  const calls = { reads: 0, rows: 0, puts: [], fetches: 0, starts: 0, forwards: 0, alarms: 0 };
  const store = new SeasonStore(
    context.ctx,
    {},
    {
      now: () => clock.now,
      fetchImpl: async () => {
        calls.fetches++;
        throw Error("No vendor reads");
      },
    },
  );
  await Promise.all(context.blocked);
  store.startUpdating = async () => {
    calls.starts++;
    throw Error("Diagnostic must not start jobs");
  };
  context.stored.set(IDENTITY_BACKFILL_KEY, {
    version: IDENTITY_AUDIT_VERSION + identityPolicy.auditVersionOffset,
    complete: true,
    coverageRevision: null,
  });
  for (let i = 0; i < count; i++) {
    const id = i ? `private-candidate-${String(i).padStart(4, "0")}` : "849845";
    context.stored.set(prefix + id, {
      league: "mlb",
      type: "game",
      id,
      vendors: { mlb: id },
      facts: { season: fixture.season, date: game.officialDate, away: "PHI", home: "ATL" },
      roster: "private-roster",
      subscriptions: ["private-subscription"],
    });
  }
  context.stored.set("push:reminder-games", {
    games: [{ id: "private-link", season: fixture.season }],
  });
  context.stored.set("push:devices", {
    "private-device": { endpoint: "https://example.test/private" },
  });
  const requestPath = listMlbRequests(fixture.season, clock.now).seasonGames;
  const catalogKey = nameStoredFeedKey(await nameFeedKey("seasonGames", requestPath));
  context.stored.set(catalogKey, {
    answer: { at: clock.now - 1000, data: { dates: [{ games: [structuredClone(game)] }] } },
  });
  const wrapRead =
    (original) =>
    async (...args) => {
      calls.reads++;
      return original(...args);
    };
  context.ctx.storage.get = wrapRead(context.ctx.storage.get);
  const transaction = context.ctx.storage.transaction;
  context.ctx.storage.transaction = (callback) =>
    transaction(async (inner) =>
      callback({
        ...inner,
        get: wrapRead(inner.get),
        list: async (options) => {
          assert.ok([prefix, IDENTITY_ERROR_PREFIX].includes(options.prefix));
          assert.ok(options.limit <= IDENTITY_WORK_PER_RUN);
          const rows = await inner.list(options);
          calls.rows += rows.size;
          return rows;
        },
        put: async (key, value) => {
          assert.equal(key, IDENTITY_WORK_KEY);
          calls.puts.push(key);
          return inner.put(key, value);
        },
        delete: async () => assert.fail("No data deletion"),
      }),
    );
  context.ctx.storage.put = async () => assert.fail("No direct data writes");
  context.ctx.storage.delete = async () => assert.fail("No direct deletion");
  context.ctx.storage.setAlarm = async () => {
    calls.alarms++;
    assert.fail("No alarm changes");
  };
  const env = {
    APP_KEY: "k3y",
    ACCESS_CODE: "EXAMPLE",
    ACCESS_SIGNING_KEY: "example-signing-key",
    STORE: {
      idFromName: () => "store",
      get: () => ({
        fetch: async (request) => {
          calls.forwards++;
          return store.fetch(new Request(request));
        },
      }),
    },
  };
  const url = `https://example.test/k3y${IDENTITY_EVIDENCE_PATH}`;
  const cookie = (await createAccessCookie(new Request(url), env, "/k3y")).split(";")[0];
  const request = (query = `season=${fixture.season}`, options = {}) =>
    worker.fetch(new Request(url + "?" + query, { headers: { cookie }, ...options }), env);
  const before = structuredClone([...context.stored]);
  return { ...context, store, clock, calls, env, url, cookie, catalogKey, request, before };
}
function assertPreserved(h) {
  assert.deepEqual(
    [...h.stored].filter(([key]) => key !== IDENTITY_WORK_KEY),
    h.before,
  );
  assert.equal(h.calls.fetches, 0);
  assert.equal(transportCalls, 0);
  assert.equal(h.calls.starts, 0);
  assert.equal(h.calls.alarms, 0);
  assert.ok(h.calls.puts.every((key) => key === IDENTITY_WORK_KEY));
}

test("actual authenticated MLB Worker returns only bounded aggregate evidence and preserves all data", async () => {
  const h = await createHarness(30);
  const response = await h.request();
  const body = await response.json();
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(body.available, true);
  assert.ok(body.examined > 0 && body.examined < 30);
  assert.equal(body.classifications["coherent supported"], 1);
  assert.equal(body.acceptanceEstablished, false);
  assert.equal(body.source.coverage, "one_configured_season");
  assert.equal(body.source.freshness, "retained_not_refetched");
  assert.equal(body.population.exhausted, false);
  assert.equal(body.population.coherentSnapshot, false);
  assert.match(body.continuation, /^[0-9a-f-]{36}$/);
  assert.ok(h.calls.reads + h.calls.rows + h.calls.puts.length <= IDENTITY_WORK_PER_RUN);
  const text = JSON.stringify(body);
  for (const secret of ["849845", "private-", prefix, h.catalogKey, "example.test"])
    assert.ok(!text.includes(secret));
  assertPreserved(h);
});
test("anonymous, wrong-key and unconfigured-auth requests cannot collect or reserve work", async () => {
  const h = await createHarness();
  assert.equal((await worker.fetch(new Request(h.url + "?season=2026"), h.env)).status, 401);
  assert.equal(
    (await worker.fetch(new Request(h.url.replace("k3y", "wrong") + "?season=2026"), h.env)).status,
    404,
  );
  assert.equal(
    (await worker.fetch(new Request(h.url + "?season=2026"), { ...h.env, ACCESS_CODE: undefined }))
      .status,
    503,
  );
  assert.equal(h.calls.forwards, 0);
  assert.equal(h.calls.puts.length, 0);
  assertPreserved(h);
});
test("methods, endpoints, source URLs, limits, cursor values and duplicate parameters cannot widen collection", async () => {
  const h = await createHarness();
  for (const query of [
    "",
    "season=1900",
    "season=2026&season=2025",
    "season=2026&limit=999999",
    "season=2026&url=https://example.test",
    "cursor=identity:entity:mlb:game:123",
    "season=2026&cursor=00000000-0000-0000-0000-000000000000",
  ])
    assert.equal((await h.request(query)).status, 400);
  assert.equal(
    (await h.store.fetch(new Request("https://store/identity-evidence", { method: "POST" })))
      .status,
    405,
  );
  assert.equal(
    (
      await worker.fetch(
        new Request("https://example.test/identity-evidence?season=2026", {
          headers: { cookie: h.cookie },
        }),
        h.env,
      )
    ).status,
    404,
  );
  assert.equal(h.calls.puts.length, 0);
  assertPreserved(h);
});
test("rapid repeats and concurrent continuations are idempotent and paced", async () => {
  const h = await createHarness(30);
  const first = await (await h.request()).json();
  const before = h.calls.puts.length;
  assert.equal((await h.request()).status, 409);
  assert.equal(h.calls.puts.length, before);
  const reads = h.calls.reads;
  const rows = h.calls.rows;
  assert.equal((await h.request(`cursor=${first.continuation}`)).status, 429);
  assert.equal(h.calls.reads, reads);
  assert.equal(h.calls.rows, rows);
  h.clock.now += IDENTITY_WORK_INTERVAL_MS;
  const [left, right] = await Promise.all([
    h.request(`cursor=${first.continuation}`),
    h.request(`cursor=${first.continuation}`),
  ]);
  assert.deepEqual([left.status, right.status].sort(), [200, 409]);
  const consumed = await (right.status === 409 ? right : left).json();
  assert.equal(consumed.available, false);
  assert.equal(consumed.reason, "continuation_consumed");
  assert.ok(!("classifications" in consumed));
  assert.equal(h.calls.puts.length, before + 1);
  assertPreserved(h);
});
test("resumption across bounded batches never claims an atomic population snapshot", async () => {
  const h = await createHarness(30);
  let body = await (await h.request()).json();
  while (body.continuation) {
    h.clock.now += IDENTITY_WORK_INTERVAL_MS;
    body = await (await h.request(`cursor=${body.continuation}`)).json();
  }
  assert.equal(body.examined, 30);
  assert.equal(body.population.exhausted, true);
  assert.equal(body.population.coherentSnapshot, false);
  assert.equal(body.acceptanceEstablished, false);
  assert.equal(body.classifications.unresolved, 29);
  assertPreserved(h);
});
test("lost or expired opaque continuation is unavailable rather than an empty successful scan", async () => {
  const h = await createHarness(30);
  const body = await (await h.request()).json();
  const restarted = createIdentityEvidenceRead({ storage: h.ctx.storage, now: () => h.clock.now });
  assert.equal(
    (await restarted(new Request(`https://store/identity-evidence?cursor=${body.continuation}`)))
      .status,
    410,
  );
  h.clock.now += 16 * 60 * 1000;
  const response = await h.request(`cursor=${body.continuation}`);
  assert.equal(response.status, 410);
  assert.equal((await response.json()).available, false);
  assertPreserved(h);
});
test("pending or obsolete audit, exhausted budget and concurrent audit reservations cannot be bypassed", async () => {
  for (const patch of [{ complete: false }, { version: 3 }]) {
    const h = await createHarness();
    h.stored.set(IDENTITY_BACKFILL_KEY, { ...h.stored.get(IDENTITY_BACKFILL_KEY), ...patch });
    h.before = structuredClone([...h.stored]);
    assert.equal((await h.request()).status, 429);
    assert.equal(h.calls.puts.length, 0);
    assertPreserved(h);
  }
  const h = await createHarness();
  h.stored.set(IDENTITY_WORK_KEY, {
    day: Math.floor(h.clock.now / 86400000),
    used: IDENTITY_WORK_PER_DAY,
    nextAt: h.clock.now,
  });
  assert.equal((await h.request()).status, 429);
  assert.equal(h.calls.puts.length, 0);
});
test("missing, excessive or changed retained provider catalogs stay unavailable and spend only the reserved slice", async () => {
  const h = await createHarness();
  h.stored.delete(h.catalogKey);
  h.before = structuredClone([...h.stored]);
  assert.equal((await h.request()).status, 503);
  assert.equal(h.calls.puts.length, 1);
  assertPreserved(h);
  const changing = await createHarness(30);
  const first = await (await changing.request()).json();
  const record = changing.stored.get(changing.catalogKey);
  record.answer.data.dates[0].games[0].officialDate = "2026-01-01";
  changing.stored.set(changing.catalogKey, record);
  changing.before = structuredClone(
    [...changing.stored].filter(([key]) => key !== IDENTITY_WORK_KEY),
  );
  changing.clock.now += IDENTITY_WORK_INTERVAL_MS;
  const response = await changing.request(`cursor=${first.continuation}`);
  assert.equal(response.status, 409);
  assert.equal((await response.json()).reason, "catalog_changed_restart");
  assertPreserved(changing);
});
test("storage failure reports no private exception text and cannot refund reserved work", async () => {
  const h = await createHarness();
  const get = h.ctx.storage.get;
  h.ctx.storage.get = async (key) => {
    if (key === h.catalogKey) throw Error("private-failure-id");
    return get(key);
  };
  const response = await h.request();
  assert.equal(response.status, 503);
  const body = await response.json();
  assert.equal(body.reason, "evidence_read_failed");
  assert.ok(!JSON.stringify(body).includes("private-"));
  assert.equal(h.calls.puts.length, 1);
  assertPreserved(h);
});

test("active paced collection remains resumable beyond the idle-expiry duration", async () => {
  const h = await createHarness(200);
  let body = await (await h.request()).json();
  while (body.continuation) {
    h.clock.now += IDENTITY_WORK_INTERVAL_MS;
    body = await (await h.request(`cursor=${body.continuation}`)).json();
    assert.equal(body.available, true);
  }
  assert.equal(body.examined, 200);
  assertPreserved(h);
});
test("future, oversized and malformed catalogs stay unavailable without data mutation", async () => {
  for (const change of [
    (record) => {
      record.answer.at += 100000;
    },
    (record) => {
      record.answer.data.dates = [
        { games: Array.from({ length: 10001 }, () => structuredClone(game)) },
      ];
    },
    (record) => {
      record.answer.data.dates = [
        {
          games: Array.from({ length: 5000 }, () => ({
            ...structuredClone(game),
            gameDate: String.fromCodePoint(0xe9).repeat(40),
          })),
        },
      ];
    },
    (record) => {
      record.answer.data.dates = null;
    },
  ]) {
    const h = await createHarness();
    const record = h.stored.get(h.catalogKey);
    change(record);
    h.stored.set(h.catalogKey, record);
    h.before = structuredClone([...h.stored]);
    const response = await h.request();
    assert.equal(response.status, 503);
    assert.equal((await response.json()).reason, "retained_catalog_unavailable");
    assertPreserved(h);
  }
});
test("supported game existence does not hide corrupt retained facts through the real Worker", async () => {
  const h = await createHarness();
  const entry = h.stored.get(prefix + "849845");
  entry.facts.date = "2026-01-01";
  h.stored.set(prefix + "849845", entry);
  h.before = structuredClone([...h.stored]);
  const body = await (await h.request()).json();
  assert.equal(body.classifications["inconsistent supported"], 1);
  assert.equal(body.classifications["coherent supported"], 0);
  assertPreserved(h);
});
test("public health and old resolver routes gain no diagnostic response or behavior", async () => {
  const h = await createHarness();
  h.store.startUpdating = async () => {
    h.calls.starts++;
  };
  const old = await h.store.recordIds.resolve("game", "849845");
  assert.equal(old, "849845");
  const response = await worker.fetch(
    new Request("https://example.test/health?season=2026&cursor=private"),
    h.env,
  );
  const body = await response.json();
  assert.equal(body.classifications, undefined);
  assert.equal(body.continuation, undefined);
  assert.equal(h.calls.puts.length, 0);
  assert.equal(h.calls.fetches, 0);
  const link = await worker.fetch(
    new Request("https://example.test/k3y/record-id?type=game&id=849845", {
      headers: { cookie: h.cookie },
    }),
    h.env,
  );
  assert.equal(link.status, 200);
  assert.equal((await link.json()).id, "849845");
});

test("shared audit and diagnostic admission cannot spend the same allowance slice concurrently", async () => {
  const h = await createHarness();
  const [diagnostic, audit] = await Promise.all([
    h.request(),
    reserveIdentityWork(h.ctx.storage, h.clock.now),
  ]);
  assert.equal(Number(diagnostic.status === 200) + Number(audit), 1);
  assert.equal(h.calls.puts.length, 1);
  assertPreserved(h);
});
test("changed credentials and unsupported ID mode cannot reuse a diagnostic continuation", async () => {
  const h = await createHarness(30);
  const body = await (await h.request()).json();
  const writes = h.calls.puts.length;
  h.env.ACCESS_CODE = "CHANGED";
  assert.equal((await h.request(`cursor=${body.continuation}`)).status, 401);
  assert.equal(h.calls.puts.length, writes);
  const mode = await createHarness();
  mode.stored.set(nameIdentityModeKey("mlb"), "internal");
  mode.before = structuredClone([...mode.stored]);
  assert.equal((await mode.request()).status, 429);
  assert.equal(mode.calls.puts.length, 0);
  assertPreserved(mode);
});
test("a cache change between initial capture and snapshot read forces an explicit restart", async () => {
  const h = await createHarness();
  const get = h.ctx.storage.get;
  h.ctx.storage.get = async (key) => {
    const saved = await get(key);
    if (key === h.catalogKey) {
      const changed = structuredClone(saved);
      changed.answer.data.dates[0].games[0].officialDate = "2026-01-01";
      h.stored.set(key, changed);
    }
    return saved;
  };
  const response = await h.request();
  assert.equal(response.status, 409);
  assert.equal((await response.json()).reason, "catalog_changed_restart");
  assert.equal(h.calls.puts.length, 1);
  assert.equal(h.calls.fetches, 0);
});
test("a reservation failure is sanitized and cannot start collection", async () => {
  const h = await createHarness();
  h.ctx.storage.transaction = async () => {
    throw Error("private-reservation-context");
  };
  const response = await h.request();
  assert.equal(response.status, 503);
  const body = await response.json();
  assert.equal(body.reason, "evidence_read_failed");
  assert.ok(!JSON.stringify(body).includes("private-"));
  assert.equal(h.calls.puts.length, 0);
  assertPreserved(h);
});

test("malformed reservation counters cannot bypass or rewrite the shared allowance", async () => {
  for (const patch of [
    { day: "unknown" },
    { day: -1 },
    { used: -1 },
    { used: Number.NaN },
    { nextAt: Number.NaN },
    { nextAt: -1 },
  ]) {
    const h = await createHarness();
    const budget = { day: Math.floor(h.clock.now / 86400000), used: 0, nextAt: 0, ...patch };
    h.stored.set(IDENTITY_WORK_KEY, budget);
    assert.equal((await h.request()).status, 429);
    assert.equal(h.calls.puts.length, 0);
    assert.equal(h.calls.rows, 0);
    assert.deepEqual(h.stored.get(IDENTITY_WORK_KEY), budget);
  }
});

test("full captured season catalog works through the actual Worker without retaining unrelated metadata", async () => {
  const h = await createHarness();
  const record = h.stored.get(h.catalogKey);
  record.answer.data = structuredClone(fixture.responses.seasonGames);
  h.stored.set(h.catalogKey, record);
  h.before = structuredClone([...h.stored]);
  const response = await h.request();
  const body = await response.json();
  assert.equal(response.status, 200);
  assert.equal(
    body.source.games,
    fixture.responses.seasonGames.dates.flatMap((day) => day.games).length,
  );
  assert.equal(body.classifications["coherent supported"], 1);
  assert.equal(body.source.completeness, "not_established");
  assertPreserved(h);
});
test("unrelated cached roster fields are neither exported nor used as game identity evidence", async () => {
  const h = await createHarness(30);
  const first = await (await h.request()).json();
  const record = h.stored.get(h.catalogKey);
  record.answer.data.dates[0].games[0].privateRoster = "private-pitcher-metadata".repeat(100000);
  h.stored.set(h.catalogKey, record);
  h.before = structuredClone([...h.stored].filter(([key]) => key !== IDENTITY_WORK_KEY));
  h.clock.now += IDENTITY_WORK_INTERVAL_MS;
  const body = await (await h.request(`cursor=${first.continuation}`)).json();
  assert.equal(body.available, true);
  assert.ok(!JSON.stringify(body).includes("private-"));
  assert.equal(body.acceptanceEstablished, false);
  assertPreserved(h);
});

test("failed-source recovery and incomplete structural checks retain priority over diagnostics", async () => {
  for (const patch of [
    { missingEntries: 1 },
    { missingFacts: 1 },
    { conflicts: 1 },
    { retryAfter: 0, failed: true },
  ]) {
    const h = await createHarness();
    const { failed, ...progress } = patch;
    h.stored.set(IDENTITY_BACKFILL_KEY, { ...h.stored.get(IDENTITY_BACKFILL_KEY), ...progress });
    if (failed) h.stored.set(`${IDENTITY_ERROR_PREFIX}failed:private-source`, 1);
    h.before = structuredClone([...h.stored]);
    const response = await h.request();
    assert.equal(response.status, 429);
    assert.equal(h.calls.puts.length, 0);
    assert.equal(await reserveIdentityWork(h.ctx.storage, h.clock.now), true);
    assertPreserved(h);
  }
});

test("all viewers together can spend at most the first five percent and leave required audit headroom", async () => {
  const h = await createHarness();
  let accepted = 0;
  for (let attempt = 0; attempt <= IDENTITY_WORK_PER_DAY / IDENTITY_WORK_PER_RUN; attempt++) {
    const response = await h.request();
    if (response.status !== 200) {
      assert.equal(response.status, 429);
      break;
    }
    accepted += 1;
    h.clock.now += IDENTITY_WORK_INTERVAL_MS;
  }
  assert.equal(accepted * IDENTITY_WORK_PER_RUN, IDENTITY_WORK_PER_DAY / 20);
  const progress = h.stored.get(IDENTITY_BACKFILL_KEY);
  h.stored.set(IDENTITY_BACKFILL_KEY, { ...progress, complete: false });
  h.before = structuredClone([...h.stored].filter(([key]) => key !== IDENTITY_WORK_KEY));
  assert.equal(await reserveIdentityWork(h.ctx.storage, h.clock.now), true);
  assert.equal(
    h.stored.get(IDENTITY_WORK_KEY).used,
    IDENTITY_WORK_PER_DAY / 20 + IDENTITY_WORK_PER_RUN,
  );
  assertPreserved(h);
});

test("a coverage revision changed and re-audited between batches cannot combine old counts", async () => {
  const h = await createHarness(30);
  const first = await (await h.request()).json();
  h.stored.set(IDENTITY_COVERAGE_KEY, "private-new-revision");
  h.stored.set(IDENTITY_BACKFILL_KEY, {
    ...h.stored.get(IDENTITY_BACKFILL_KEY),
    coverageRevision: "private-new-revision",
  });
  h.clock.now += IDENTITY_WORK_INTERVAL_MS;
  const writes = h.calls.puts.length;
  const response = await h.request(`cursor=${first.continuation}`);
  const body = await response.json();
  assert.equal(response.status, 409);
  assert.equal(body.reason, "coverage_changed_restart");
  assert.ok(!("classifications" in body));
  assert.ok(!JSON.stringify(body).includes("private-"));
  assert.equal(h.calls.puts.length, writes);
});

test("a revision changing after admission and before collection invalidates the reserved batch", async () => {
  const h = await createHarness();
  const get = h.ctx.storage.get;
  h.ctx.storage.get = async (key) => {
    const value = await get(key);
    if (key === h.catalogKey) h.stored.set(IDENTITY_COVERAGE_KEY, "private-raced-revision");
    return value;
  };
  const response = await h.request();
  assert.equal(response.status, 409);
  assert.equal((await response.json()).reason, "coverage_changed_restart");
  assert.equal(h.calls.puts.length, 1);
});

test("consumed tokens return no stale evidence after catalog or ledger inputs change", async () => {
  const h = await createHarness(30);
  const first = await (await h.request()).json();
  h.clock.now += IDENTITY_WORK_INTERVAL_MS;
  const second = await (await h.request(`cursor=${first.continuation}`)).json();
  h.stored.set(IDENTITY_COVERAGE_KEY, "private-change");
  const writes = h.calls.puts.length;
  const replay = await (await h.request(`cursor=${first.continuation}`)).json();
  assert.equal(replay.available, false);
  assert.equal(replay.continuation, second.continuation);
  assert.ok(!("classifications" in replay));
  assert.equal(h.calls.puts.length, writes);
});

test("empty, malformed or wrong-competition retained catalogs cannot produce evidence", async () => {
  for (const games of [
    [],
    [{ ...game, officialDate: undefined }],
    [{ ...game, gameType: "S" }],
    [{ ...game, season: fixture.season - 1 }],
  ]) {
    const h = await createHarness();
    const record = h.stored.get(h.catalogKey);
    record.answer.data.dates[0].games = games;
    h.stored.set(h.catalogKey, record);
    h.before = structuredClone([...h.stored]);
    const response = await h.request();
    assert.equal(response.status, 503);
    assert.equal((await response.json()).available, false);
    assertPreserved(h);
  }
  for (const patch of [{ officialDate: undefined }, { gameType: "S" }]) {
    const h = await createHarness();
    const record = h.stored.get(h.catalogKey);
    record.answer.data.dates[0].games.push({ ...game, ...patch });
    h.stored.set(h.catalogKey, record);
    assert.equal((await h.request()).status, 503);
  }
});

test("missing retained facts remain unresolved in aggregate output", async () => {
  const h = await createHarness();
  delete h.stored.get(prefix + "849845").facts.away;
  h.before = structuredClone([...h.stored]);
  const body = await (await h.request()).json();
  assert.equal(body.classifications["coherent supported"], 0);
  assert.equal(body.classifications.unresolved, 1);
  assert.equal(body.reasons.retained_facts_incomplete, 1);
  assertPreserved(h);
});

test("actual complete-but-failed audit recovery wins while diagnostic collection is refused", async () => {
  const { ctx, stored } = createDurableObjectContext();
  const now = () => Date.parse(fixture.now);
  stored.set(IDENTITY_BACKFILL_KEY, {
    version: IDENTITY_AUDIT_VERSION + identityPolicy.auditVersionOffset,
    complete: true,
    coverageRevision: null,
  });
  stored.set(`${IDENTITY_ERROR_PREFIX}failed:private-source`, 1);
  const audit = createIdentityBackfill(
    ctx.storage,
    {
      lookup: {},
      auditVersionOffset: identityPolicy.auditVersionOffset,
      isInternalMode: async () => false,
      describeSource: async () => null,
      hasFailedSources: async () => true,
      forgetSource: async () => false,
      registerObservations: async () => [],
    },
    now,
  );
  const diagnostic = createIdentityEvidenceRead({ storage: ctx.storage, now });
  const [response] = await Promise.all([
    diagnostic(new Request(`https://store/identity-evidence?season=${fixture.season}`)),
    audit.backfillWhenDue({}),
  ]);
  assert.equal(response.status, 429);
  assert.equal(stored.get(IDENTITY_WORK_KEY).used, IDENTITY_WORK_PER_RUN);
  assert.equal(stored.get(IDENTITY_BACKFILL_KEY).recoveryAttempt, 1);
  assert.equal(stored.get(IDENTITY_BACKFILL_KEY).complete, false);
});

test("initial nonempty coverage revision is pinned without disclosing it", async () => {
  const h = await createHarness();
  h.stored.set(IDENTITY_COVERAGE_KEY, "private-initial-revision");
  h.stored.get(IDENTITY_BACKFILL_KEY).coverageRevision = "private-initial-revision";
  h.before = structuredClone([...h.stored]);
  const response = await h.request();
  const body = await response.json();
  assert.equal(response.status, 200);
  assert.ok(!JSON.stringify(body).includes("private-"));
  assertPreserved(h);
});

test("catalogs with no independently usable matchup remain unavailable", async () => {
  const h = await createHarness();
  const record = h.stored.get(h.catalogKey);
  record.answer.data.dates[0].games[0].teams = {
    away: { team: { id: 900001 } },
    home: { team: { id: 900002 } },
  };
  h.stored.set(h.catalogKey, record);
  assert.equal((await h.request()).status, 503);
});
