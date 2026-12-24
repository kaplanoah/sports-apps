import test, { after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import worker from "../worker/src/index.js";
import { SeasonStore } from "../worker/src/store.js";
import { identityPolicy } from "../worker/src/identity-policy.js";
import { readGameEvidence } from "../worker/src/identity-evidence.js";
import { listMlbRequests } from "../worker/src/adapters/feed-requests.js";
import {
  nameRotationKey,
  describeClubStarts,
  listClubStarterIds,
} from "../worker/src/adapters/rotations.js";
import { readScheduleRevision } from "../worker/src/season-updater.js";
import { SCHEDULE_EDITION } from "../page/js/snapshot.js";
import { readClubId } from "../page/js/mlb-ids.js";
import { nameFeedKey, nameStoredFeedKey } from "../../../shared/worker/feed-keeper.js";
import {
  createIdentityLookup,
  IDENTITY_BACKFILL_KEY,
  IDENTITY_WORK_KEY,
  IDENTITY_COVERAGE_KEY,
} from "../../../shared/worker/identity.js";
import {
  createIdentityBackfill,
  IDENTITY_AUDIT_VERSION,
  IDENTITY_WORK_PER_RUN,
  IDENTITY_WORK_INTERVAL_MS,
} from "../../../shared/worker/identity-backfill.js";
import { createDurableObjectContext } from "../../../tests/durable-object-context.js";
import { createAccessCookie } from "../../../shared/worker/access-gate.js";

const originalFetch = globalThis.fetch;
let networkCalls = 0;
globalThis.fetch = async () => {
  networkCalls++;
  throw Error("No diagnostic network transport");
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
const rotationFixture = JSON.parse(
  readFileSync(new URL("./fixtures/rotation-identity-schedule.json", import.meta.url), "utf8"),
);
const BASE_TIME = Date.parse(fixture.now);
const marker = "schedule-revisions/2026";

async function createHarness(facts = {}) {
  const context = createDurableObjectContext();
  const clock = { at: BASE_TIME };
  const store = new SeasonStore(
    context.ctx,
    {},
    { now: () => clock.at, fetchImpl: async () => assert.fail("No upstream calls") },
  );
  await Promise.all(context.blocked);
  const id = String(game.gamePk);
  await store.identities.lookup.save([
    {
      type: "game",
      vendor: "mlb",
      vendorId: id,
      internalId: id,
      evidence: { method: "existing-id" },
      facts: {
        season: fixture.season,
        date: game.officialDate,
        away: readClubId(game.teams.away.team.id),
        home: readClubId(game.teams.home.team.id),
        ...facts,
      },
    },
  ]);
  const entry = await store.identities.lookup.readEntry("game", id);
  const catalogKey = nameStoredFeedKey(
    await nameFeedKey("seasonGames", listMlbRequests(fixture.season, BASE_TIME).seasonGames),
  );
  context.stored.set(catalogKey, {
    answer: { at: BASE_TIME - 1000, data: { dates: [{ games: [structuredClone(game)] }] } },
  });
  context.stored.set(marker, { edition: SCHEDULE_EDITION, revision: 1, isWhole: true });
  context.stored.set("push:reminder-games", { games: [{ id: "private-link", season: 2025 }] });
  context.stored.set("push:devices", {
    "private-device": { endpoint: "https://example.test/private" },
  });
  const get = context.ctx.storage.get;
  context.ctx.storage.get = async (key) => {
    assert.ok(
      key !== catalogKey && key !== marker && !key.startsWith("rotations/"),
      "Evidence reads stay inside the audit transaction",
    );
    return get(key);
  };
  const read = () =>
    context.ctx.storage.transaction(async (transaction) => {
      const current = await createIdentityLookup(transaction, "mlb").readEntry("game", id);
      let gets = 0;
      const body = await readGameEvidence(
        {
          get: async (key) => {
            gets++;
            return transaction.get(key);
          },
        },
        current,
        clock.at,
      );
      assert.ok(gets <= IDENTITY_WORK_PER_RUN / 2);
      return body;
    });
  return { ...context, clock, store, entry, id, catalogKey, read };
}

function assertPrivate(body) {
  const text = JSON.stringify(body);
  for (const value of [
    "849845",
    "666200",
    "private-",
    "example.test",
    "identity:",
    "rotations/",
    "feed:",
  ])
    assert.ok(!text.includes(value));
  assert.equal(body.acceptanceEstablished, false);
  assert.equal(body.populationComplete, false);
}

async function finishAudit(h) {
  h.stored.set(IDENTITY_BACKFILL_KEY, {
    version: IDENTITY_AUDIT_VERSION + identityPolicy.auditVersionOffset,
    coverageRevision: h.stored.get(IDENTITY_COVERAGE_KEY) ?? null,
    complete: false,
    phase: "vendors",
    cursor: "",
    checkedDocuments: 0,
  });
  for (let attempt = 0; attempt < 100; attempt++) {
    await h.store.identities.backfillWhenDue(h.store.docs);
    const status = await h.store.identities.readStatus();
    if (status.backfill.complete) return status;
    h.clock.at += IDENTITY_WORK_INTERVAL_MS;
  }
  assert.fail("Bounded audit did not finish");
}

test("same-transaction evidence supports a real same-number game without changing any stored value", async () => {
  const h = await createHarness();
  const before = structuredClone([...h.stored]);
  const body = await h.read();
  assert.equal(body.classification, "coherent supported");
  assert.equal(body.consistency, "same_transaction");
  assert.equal(body.selected, 1);
  assert.equal(body.examined, 1);
  assert.equal(body.unexamined, 0);
  assert.equal(body.source.season, 2026);
  assert.equal(body.source.sport, 1);
  assert.equal(body.source.completeness, "not_established");
  assert.equal(body.populationUnexamined, null);
  assertPrivate(body);
  assert.deepEqual([...h.stored], before);
  assert.equal(networkCalls, 0);
});

test("exact typed ID selects a 2026 game despite retained season and date overlaid by a 2025 rotation", async () => {
  const h = await createHarness({ season: 2025, date: "2025-06-01" });
  const answer = structuredClone(rotationFixture);
  for (const side of Object.values(answer.dates[0].games[0].teams))
    if (side.team.id === 143) side.probablePitcher.id = Number(h.id);
  const ids = listClubStarterIds(answer, "PHI");
  const rotation = describeClubStarts({
    club: "PHI",
    from: "2025-01-01",
    through: "2025-12-31",
    schedule: answer,
    pitchers: new Map(ids.map((id) => [id, { id, name: "Example", hand: "R", starts: [] }])),
  });
  h.stored.set(nameRotationKey(2025, "PHI"), rotation);
  const before = structuredClone([...h.stored]);
  const body = await h.read();
  assert.equal(body.classification, "inconsistent supported");
  assert.deepEqual(body.inconsistentFields, ["season", "date"]);
  assert.equal(body.rotations.matchingRows, 1);
  assert.equal(body.source.game, true);
  assertPrivate(body);
  assert.deepEqual([...h.stored], before);
});

test("missing or incomplete retained cache and missing marker refuse without writes or refresh", async () => {
  for (const kind of [
    "missing",
    "empty",
    "malformed",
    "future",
    "oversized",
    "marker",
    "partial",
  ]) {
    const h = await createHarness();
    if (kind === "missing") h.stored.delete(h.catalogKey);
    if (kind === "empty") h.stored.get(h.catalogKey).answer.data.dates = [];
    if (kind === "malformed")
      delete h.stored.get(h.catalogKey).answer.data.dates[0].games[0].officialDate;
    if (kind === "future") h.stored.get(h.catalogKey).answer.at = BASE_TIME + 1;
    if (kind === "oversized") h.stored.get(h.catalogKey).answer.data.extra = "x".repeat(2_000_001);
    if (kind === "marker") h.stored.delete(marker);
    if (kind === "partial") h.stored.get(marker).isWhole = false;
    const before = structuredClone([...h.stored]);
    const body = await h.read();
    assert.equal(body.available, false, kind);
    assert.equal(body.examined, 0);
    assert.equal(body.unresolved, 1);
    assertPrivate(body);
    assert.deepEqual([...h.stored], before);
  }
});

test("a direct missing-marker read never calls the ensure helper or creates a marker", async () => {
  let reads = 0;
  const value = await readScheduleRevision(
    {
      read: async () => {
        reads++;
        return null;
      },
    },
    2026,
  );
  assert.equal(value, null);
  assert.equal(reads, 1);
});

test("unavailable game identity and missing retained facts stay unresolved", async () => {
  const h = await createHarness();
  const record = h.stored.get(h.catalogKey);
  record.answer.data.dates[0].games[0].gamePk = Number(h.id) + 1;
  let body = await h.read();
  assert.equal(body.classification, "unresolved");
  assert.equal(body.unresolved, 1);
  const missing = await createHarness();
  delete missing.stored.get("identity:entity:mlb:game:" + missing.id).facts.away;
  body = await missing.read();
  assert.equal(body.classification, "unresolved");
  assert.equal(body.reason, "retained_facts_incomplete");
});

test("actual catalog, ledger and rotation changes are freshly bound even when metadata stays unchanged", async () => {
  const h = await createHarness();
  const first = await h.read();
  const revision = structuredClone(h.stored.get(marker));
  h.stored.get(h.catalogKey).answer.data.dates[0].games[0].officialDate = "2026-01-01";
  h.stored.get("identity:entity:mlb:game:" + h.id).facts.home = "NYM";
  h.stored.set(nameRotationKey(2025, "PHI"), {
    club: "PHI",
    games: [{ id: Number(h.id), date: "2025-01-01" }],
  });
  const second = await h.read();
  assert.equal(first.classification, "coherent supported");
  assert.equal(second.classification, "inconsistent supported");
  assert.deepEqual(second.inconsistentFields, ["date", "home"]);
  assert.equal(second.rotations.matchingRows, 1);
  assert.deepEqual(h.stored.get(marker), revision);
  assert.equal(second.selected, 1);
  assert.equal(second.examined, 1);
  assertPrivate(second);
});

test("the natural audit owns evidence work; repeated public health and shared-cookie requests cannot start it", async () => {
  const h = await createHarness({ date: "2026-01-01" });
  const beforeEntry = structuredClone(await h.store.identities.lookup.readEntry("game", h.id));
  const status = await finishAudit(h);
  assert.equal(status.evidence.classification, "inconsistent supported");
  assert.equal(status.backfill.complete, true);
  assert.deepEqual(await h.store.identities.lookup.readEntry("game", h.id), beforeEntry);
  assert.ok(h.stored.get(IDENTITY_WORK_KEY).used > 0);
  const saved = structuredClone([...h.stored]);
  let sourceReads = 0;
  const get = h.ctx.storage.get;
  h.ctx.storage.get = async (key) => {
    if (key === h.catalogKey) sourceReads++;
    return get(key);
  };
  h.store.startUpdating = async () => {};
  const env = {
    APP_KEY: "k3y",
    ACCESS_CODE: "EXAMPLE",
    ACCESS_SIGNING_KEY: "example-signing-key",
    STORE: {
      idFromName: () => "store",
      get: () => ({ fetch: (request) => h.store.fetch(new Request(request)) }),
    },
  };
  const url = "https://example.test/k3y/identity-evidence?season=2026&id=849845";
  const cookie = (await createAccessCookie(new Request(url), env, "/k3y")).split(";")[0];
  for (const headers of [{}, { cookie }])
    assert.equal((await worker.fetch(new Request(url, { headers }), env)).status, 404);
  const health = await worker.fetch(new Request("https://example.test/health"), env);
  const body = await health.json();
  assert.equal(body.identity.evidence.selected, 1);
  assertPrivate(body.identity.evidence);
  assert.equal(sourceReads, 0);
  assert.deepEqual([...h.stored], saved);
});

test("audit transaction supplies a bounded read-only view and overreads fail closed without stalling coverage", async () => {
  const { ctx, stored } = createDurableObjectContext();
  const key = "identity:entity:mlb:game:849845";
  stored.set(key, { type: "game", id: "849845", league: "mlb", vendors: { mlb: "849845" } });
  stored.set(IDENTITY_BACKFILL_KEY, {
    version: IDENTITY_AUDIT_VERSION,
    coverageRevision: null,
    complete: false,
    phase: "vendors",
    cursor: "",
  });
  let completed = 0;
  const audit = createIdentityBackfill(
    ctx.storage,
    {
      lookup: { indexCandidate: async () => {}, countMappingConflicts: async () => 0 },
      isInternalMode: async () => false,
      describeSource: async () => ({ kind: "mappings" }),
      hasFailedSources: async () => false,
      forgetSource: async () => false,
      registerObservations: async () => [],
      readGameEvidence: async (reader) => {
        assert.deepEqual(Object.keys(reader), ["get"]);
        for (let i = 0; i < 11; i++) {
          await reader.get(key);
          completed++;
        }
        return { available: true };
      },
    },
    () => BASE_TIME,
  );
  await audit.backfillWhenDue({});
  const status = await audit.readStatus(0);
  assert.equal(completed, IDENTITY_WORK_PER_RUN / 2);
  assert.equal(status.evidence.available, false);
  assert.equal(status.evidence.reason, "evidence_read_failed");
  assert.equal(stored.get(IDENTITY_WORK_KEY).used, IDENTITY_WORK_PER_RUN);
});

test("malformed typed associations and stored exceptions cannot widen collection or disclose inputs", async () => {
  let reads = 0;
  const unavailable = await readGameEvidence(
    {
      get: async () => {
        reads++;
        throw Error("private-source");
      },
    },
    { type: "player", vendors: { mlb: "https://example.test" } },
    BASE_TIME,
  );
  assert.equal(unavailable.available, false);
  assert.equal(reads, 0);
  assertPrivate(unavailable);
});

test("the complete recorded catalog fits the bounded source reader", async () => {
  const h = await createHarness();
  h.stored.get(h.catalogKey).answer.data = structuredClone(fixture.responses.seasonGames);
  const body = await h.read();
  assert.equal(body.classification, "coherent supported");
  assertPrivate(body);
});

test("a legitimate game sharing a starter number remains supported with both source roles", async () => {
  const h = await createHarness();
  h.stored.get(h.catalogKey).answer.data.dates[0].games[0].teams.away.probablePitcher = {
    id: Number(h.id),
  };
  const before = structuredClone([...h.stored]);
  const body = await h.read();
  assert.equal(body.classification, "coherent supported");
  assert.equal(body.source.game, true);
  assert.equal(body.source.starter, true);
  assert.deepEqual([...h.stored], before);
});

test("vendor association ID rather than internal key or retained facts selects provider evidence", async () => {
  const h = await createHarness();
  await h.store.identities.lookup.save([
    {
      type: "game",
      vendor: "mlb",
      vendorId: h.id,
      internalId: "example-minted",
      decisive: true,
      facts: h.entry.facts,
      evidence: { method: "existing-id" },
    },
  ]);
  const body = await h.ctx.storage.transaction(async (reader) =>
    readGameEvidence(
      reader,
      await createIdentityLookup(reader, "mlb").readEntry("game", "example-minted"),
      BASE_TIME,
    ),
  );
  assert.equal(body.classification, "coherent supported");
  assertPrivate(body);
});

test("association mismatches, excessive rotation scope and malformed rotation records fail closed", async () => {
  const mismatch = await createHarness();
  const body = await mismatch.ctx.storage.transaction((reader) =>
    readGameEvidence(reader, { ...mismatch.entry, id: "other" }, BASE_TIME),
  );
  assert.equal(body.reason, "association_mismatch");
  const large = await createHarness();
  const games = large.stored.get(large.catalogKey).answer.data.dates[0].games;
  const extra = structuredClone(game);
  extra.gamePk += 1;
  extra.teams.home.team.id = 121;
  extra.teams.home.probablePitcher = { id: Number(large.id) };
  games.push(extra);
  assert.equal((await large.read()).reason, "rotation_scope_exceeds_limit");
  const invalid = await createHarness();
  invalid.stored.set(nameRotationKey(2025, "PHI"), {
    club: "PHI",
    games: Array.from({ length: 1001 }, () => ({ id: 123 })),
  });
  assert.equal((await invalid.read()).reason, "rotation_evidence_unavailable");
});

test("one cohort per pass cannot repeatedly spend work as later entities are visited", async () => {
  const { ctx, stored } = createDurableObjectContext();
  for (const id of ["849845", "849846", "849847"])
    stored.set("identity:entity:mlb:game:" + id, {
      type: "game",
      id,
      league: "mlb",
      vendors: { mlb: id },
    });
  stored.set(IDENTITY_BACKFILL_KEY, {
    version: IDENTITY_AUDIT_VERSION,
    coverageRevision: null,
    complete: false,
    phase: "vendors",
    cursor: "",
  });
  let calls = 0;
  let at = BASE_TIME;
  const audit = createIdentityBackfill(
    ctx.storage,
    {
      lookup: { indexCandidate: async () => {}, countMappingConflicts: async () => 0 },
      isInternalMode: async () => false,
      describeSource: async () => ({ kind: "mappings" }),
      hasFailedSources: async () => false,
      forgetSource: async () => false,
      registerObservations: async () => [],
      readGameEvidence: async () => {
        calls++;
        return {
          available: false,
          reason: "not_available",
          selected: 1,
          examined: 0,
          unexamined: 1,
        };
      },
    },
    () => at,
  );
  for (let step = 0; step < 20 && !(await audit.readStatus(0)).backfill.complete; step++) {
    await audit.backfillWhenDue({});
    at += IDENTITY_WORK_INTERVAL_MS;
  }
  assert.equal(calls, 1);
  assert.equal((await audit.readStatus(0)).backfill.complete, true);
  const meter = structuredClone(stored.get(IDENTITY_WORK_KEY));
  await audit.backfillWhenDue({});
  assert.deepEqual(stored.get(IDENTITY_WORK_KEY), meter);
});

test("evidence admission waits for a reserved slice and charges its work", async () => {
  const { ctx, stored } = createDurableObjectContext();
  for (let i = 0; i < 17; i++) stored.set("a:" + String(i).padStart(2, "0"), {});
  for (let i = 0; i < 30; i++) stored.set("zz:" + i, {});
  const key = "identity:entity:mlb:game:849845";
  stored.set(key, { type: "game", id: "849845", league: "mlb", vendors: { mlb: "849845" } });
  stored.set(IDENTITY_BACKFILL_KEY, {
    version: IDENTITY_AUDIT_VERSION,
    coverageRevision: null,
    complete: false,
    phase: "vendors",
    cursor: "",
    checkedDocuments: 0,
  });
  let calls = 0;
  let at = BASE_TIME;
  const audit = createIdentityBackfill(
    ctx.storage,
    {
      lookup: { indexCandidate: async () => {}, countMappingConflicts: async () => 0 },
      isInternalMode: async () => false,
      describeSource: async (name) => (name === key ? { kind: "mappings" } : null),
      hasFailedSources: async () => false,
      forgetSource: async () => false,
      registerObservations: async () => [],
      readGameEvidence: async (reader) => {
        calls++;
        for (let i = 0; i < 10; i++) await reader.get(key);
        return { available: false };
      },
    },
    () => at,
  );
  await audit.backfillWhenDue({});
  assert.equal(calls, 0);
  const before = stored.get(IDENTITY_BACKFILL_KEY).checkedDocuments;
  at += IDENTITY_WORK_INTERVAL_MS;
  await audit.backfillWhenDue({});
  assert.equal(calls, 1);
  assert.ok(
    stored.get(IDENTITY_BACKFILL_KEY).checkedDocuments - before <= IDENTITY_WORK_PER_RUN / 2,
  );
});
