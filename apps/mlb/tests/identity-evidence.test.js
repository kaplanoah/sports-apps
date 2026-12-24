import test, { after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import worker from "../worker/src/index.js";
import { SeasonStore } from "../worker/src/store.js";
import { identityPolicy } from "../worker/src/identity-policy.js";
import { createSnapshotLoader } from "../worker/src/snapshot.js";
import {
  readEvidenceCohort,
  describeUnavailableEvidence,
} from "../worker/src/identity-evidence.js";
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
  IDENTITY_BACKFILL_KEY,
  IDENTITY_WORK_KEY,
  IDENTITY_COVERAGE_KEY,
  nameIdentityModeKey,
} from "../../../shared/worker/identity.js";
import {
  createIdentityBackfill,
  IDENTITY_AUDIT_VERSION,
  IDENTITY_WORK_PER_RUN,
  IDENTITY_WORK_INTERVAL_MS,
  EVIDENCE_READ_LIMIT,
  EVIDENCE_SOURCE_LIMIT,
  EVIDENCE_ALLOWANCE_CEILING,
} from "../../../shared/worker/identity-backfill.js";
import { createDurableObjectContext } from "../../../tests/durable-object-context.js";
import { CURRENT_SEASON_PATH } from "../../../shared/page/store-path.js";
import { createAccessCookie } from "../../../shared/worker/access-gate.js";

const originalFetch = globalThis.fetch;
let networkCalls = 0;
globalThis.fetch = async () => {
  networkCalls++;
  assert.fail("No diagnostic network transport");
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
    answer: {
      at: BASE_TIME - 1000,
      data: { dates: [{ date: game.officialDate, games: [structuredClone(game)] }] },
    },
  });
  context.stored.set(CURRENT_SEASON_PATH, { season: fixture.season });
  context.stored.set(marker, { edition: SCHEDULE_EDITION, revision: 1, isWhole: true });
  context.stored.set("push:reminder-games", { games: [{ id: "private-link", season: 2025 }] });
  context.stored.set("push:devices", {
    "private-device": { endpoint: "https://example.test/private" },
  });
  const answer = structuredClone(rotationFixture);
  for (const side of Object.values(answer.dates[0].games[0].teams))
    if (side.team.id === 143) side.probablePitcher.id = Number(id);
  const ids = listClubStarterIds(answer, "PHI");
  const rotation = describeClubStarts({
    club: "PHI",
    from: "2025-01-01",
    through: "2025-12-31",
    schedule: answer,
    pitchers: new Map(ids.map((id) => [id, { id, name: "Example", hand: "R", starts: [] }])),
  });
  context.stored.set(nameRotationKey(2025, "PHI"), rotation);
  const get = context.ctx.storage.get;
  context.ctx.storage.get = async (key) => {
    assert.ok(
      key !== catalogKey && key !== marker && !key.startsWith("rotations/"),
      "Evidence reads stay inside the audit transaction",
    );
    return get(key);
  };
  const list = context.ctx.storage.list;
  context.ctx.storage.list = async (query) => {
    assert.notEqual(query.prefix, "rotations/", "Rotation reads stay inside the audit transaction");
    return list(query);
  };
  const read = () =>
    context.ctx.storage.transaction(async (transaction) => {
      let reads = 0;
      const result = await readEvidenceCohort(
        {
          get: async (key) => {
            reads++;
            return transaction.get(key);
          },
          list: async (query) => {
            reads += query.limit;
            return transaction.list(query);
          },
        },
        "",
        clock.at,
      );
      assert.ok(reads <= EVIDENCE_READ_LIMIT);
      return result.receipt;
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

function seedComplete(h) {
  h.stored.set(IDENTITY_BACKFILL_KEY, {
    version: IDENTITY_AUDIT_VERSION + identityPolicy.auditVersionOffset,
    coverageRevision: h.stored.get(IDENTITY_COVERAGE_KEY) ?? null,
    complete: true,
    phase: "vendors",
    cursor: "",
    checkedDocuments: 999,
    missingEntries: 0,
    missingFacts: 0,
    conflicts: 0,
    savedAt: BASE_TIME - 5000,
  });
}

test("a rotation-number overlap supports a legitimate same-number game without data writes", async () => {
  const h = await createHarness();
  const before = structuredClone([...h.stored]);
  const body = await h.read();
  assert.equal(body.classification, "coherent supported");
  assert.equal(body.providerGameObserved, true);
  assert.equal(body.scope, "one_retained_rotation_document");
  assert.equal(body.consistency, "same_transaction");
  assert.equal(body.selected, 1);
  assert.equal(body.examined, 1);
  assert.equal(body.unexamined, 0);
  assert.deepEqual(body.source.availableYears, [2026]);
  assert.deepEqual(body.source.unavailableYears, [2025]);
  assertPrivate(body);
  assert.deepEqual([...h.stored], before);
  assert.equal(networkCalls, 0);
});

test("provider game overlap is prioritized over unrelated starter numbers and mutable retained year", async () => {
  const h = await createHarness({ season: 2025, date: "2025-06-01" });
  h.stored.get(nameRotationKey(2025, "PHI")).games.unshift({ id: 1, date: "2025-01-01" });
  const body = await h.read();
  assert.equal(body.classification, "inconsistent supported");
  assert.deepEqual(body.inconsistentFields, ["season"]);
  assert.equal(body.selected, 1);
  assert.equal(body.unexamined, 1);
  assert.equal(body.providerGameObserved, true);
  assertPrivate(body);
});

test("several uncertain facts still count one unresolved examined association", async () => {
  const h = await createHarness({ season: 2025, date: "2025-06-01", away: "NYM" });
  const body = await h.read();
  assert.equal(body.classification, "inconsistent supported");
  assert.deepEqual(body.unresolvedFields.sort(), ["away", "date"]);
  assert.equal(body.examined, 1);
  assert.equal(body.unresolved, 1);
  assertPrivate(body);
});

test("missing, incomplete or unmarked retained catalogs refuse without writes or refresh", async () => {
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
    assert.equal(body.unresolved, null);
    assertPrivate(body);
    assert.deepEqual([...h.stored], before);
  }
});

test("a missing-marker read does not create the legacy marker", async () => {
  let reads = 0;
  assert.equal(
    await readScheduleRevision(
      {
        read: async () => {
          reads++;
          return null;
        },
      },
      2026,
    ),
    null,
  );
  assert.equal(reads, 1);
});

test("the real archived snapshot loader retains the exact catalog key used after eviction", async () => {
  const h = await createHarness();
  h.clock.at = Date.parse("2027-01-02T18:00:00Z");
  h.stored.set(CURRENT_SEASON_PATH, { season: 2027 });
  const captured = JSON.parse(
    readFileSync(new URL("./fixtures/2026-09-24-evening.json", import.meta.url), "utf8"),
  );
  captured.responses.seasonGames = fixture.responses.seasonGames;
  const retained = new Map();
  const storage = {
    get: async (key) => retained.get(nameStoredFeedKey(key)),
    put: async (key, value) => {
      retained.set(nameStoredFeedKey(key), structuredClone(value));
    },
    delete: async (key) => retained.delete(nameStoredFeedKey(key)),
  };
  const paths = listMlbRequests(2026, h.clock.at);
  const fetchImpl = async (input) => {
    const url = new URL(input);
    const name = Object.keys(paths).find((name) => paths[name] === url.pathname + url.search);
    const answer = name ? captured.responses[name] : { people: [] };
    return Response.json(answer);
  };
  const first = createSnapshotLoader({ storage, fetchImpl, now: () => h.clock.at });
  await first.loadSnapshot(2026);
  assert.ok(retained.has(h.catalogKey));
  const restarted = createSnapshotLoader({
    storage,
    now: () => h.clock.at,
    fetchImpl: async () => assert.fail("Retained archived feeds survive loader eviction"),
  });
  await restarted.loadSnapshot(2026);
  h.stored.set(h.catalogKey, retained.get(h.catalogKey));
  const before = structuredClone([...h.stored]);
  const body = await h.read();
  assert.equal(body.classification, "coherent supported");
  assert.deepEqual(body.source.availableYears, [2026]);
  assertPrivate(body);
  assert.deepEqual([...h.stored], before);
});

test("failed retained catalogs stay unknown and globally unavailable evidence stops once", async () => {
  for (const kind of ["failed", "missing", "current"]) {
    const h = await createHarness();
    seedComplete(h);
    if (kind === "failed") {
      h.stored.get(h.catalogKey).failedAt = BASE_TIME - 100;
      h.stored.get(h.catalogKey).reason = "private-failure-detail";
    }
    if (kind === "missing") h.stored.delete(h.catalogKey);
    if (kind === "current") h.stored.delete(CURRENT_SEASON_PATH);
    await h.store.identities.backfillWhenDue(h.store.docs);
    const status = await h.store.identities.readStatus();
    assert.equal(status.evidence.available, false, kind);
    assert.equal(status.evidence.unresolved, null, kind);
    assert.equal(status.evidenceSearch.stopped, true, kind);
    if (kind === "failed") assert.deepEqual(status.evidence.source.failedYears, [2026]);
    assertPrivate(status.evidence);
    const before = structuredClone([...h.stored]);
    h.clock.at += IDENTITY_WORK_INTERVAL_MS;
    await h.store.identities.backfillWhenDue(h.store.docs);
    assert.deepEqual([...h.stored], before, kind);
  }
});

test("actual catalog and ledger content are bound even while metadata markers remain unchanged", async () => {
  const h = await createHarness();
  const first = await h.read();
  const revision = structuredClone(h.stored.get(marker));
  h.stored.get(h.catalogKey).answer.data.dates[0].date = "2026-01-01";
  h.stored.get("identity:entity:mlb:game:" + h.id).facts.season = 2025;
  h.stored.get("identity:entity:mlb:game:" + h.id).facts.home = "NYM";
  const body = await h.read();
  assert.equal(first.classification, "coherent supported");
  assert.equal(body.classification, "inconsistent supported");
  assert.deepEqual(body.inconsistentFields, ["season"]);
  assert.deepEqual(body.unresolvedFields, ["date", "home"]);
  assert.deepEqual(h.stored.get(marker), revision);
  assert.equal(body.examined, 1);
  assertPrivate(body);
});

test("the useful cohort executes after an already completed v6 pass without a reset", async () => {
  const h = await createHarness({ season: 2025, date: "2025-01-01" });
  seedComplete(h);
  const progress = structuredClone(h.stored.get(IDENTITY_BACKFILL_KEY));
  const entry = structuredClone(h.entry);
  await h.store.identities.backfillWhenDue(h.store.docs);
  const status = await h.store.identities.readStatus();
  assert.equal(status.evidence.classification, "inconsistent supported");
  assert.equal(status.backfill.complete, true);
  assert.equal(status.backfill.checkedDocuments, 999);
  assert.equal(status.backfill.checkpoint.current, true);
  assert.equal(status.backfill.checkpoint.savedAt, progress.savedAt);
  assert.equal(status.backfill.checkpoint.phase, "vendors");
  assert.deepEqual(await h.store.identities.lookup.readEntry("game", h.id), entry);
  assert.equal(h.stored.get(IDENTITY_WORK_KEY).used, IDENTITY_WORK_PER_RUN);
  const saved = structuredClone([...h.stored]);
  h.clock.at += IDENTITY_WORK_INTERVAL_MS;
  await h.store.identities.backfillWhenDue(h.store.docs);
  assert.deepEqual([...h.stored], saved);
});

test("health and shared-cookie requests can only read the retained receipt", async () => {
  const h = await createHarness();
  seedComplete(h);
  await h.store.identities.backfillWhenDue(h.store.docs);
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
  const body = await (await worker.fetch(new Request("https://example.test/health"), env)).json();
  assert.equal(body.identity.evidence.examined, 1);
  assertPrivate(body.identity.evidence);
  assert.equal(sourceReads, 0);
  assert.deepEqual([...h.stored], saved);
});

test("bounded search advances to a rotation with a real typed game overlap without combining counts", async () => {
  const h = await createHarness();
  seedComplete(h);
  h.stored.set(nameRotationKey(2025, "ATL"), {
    club: "ATL",
    games: [{ id: 1, date: "2025-01-01" }],
  });
  await h.store.identities.backfillWhenDue(h.store.docs);
  let status = await h.store.identities.readStatus();
  assert.equal(status.evidence.examined, 0);
  const paced = structuredClone([...h.stored]);
  await h.store.identities.backfillWhenDue(h.store.docs);
  assert.deepEqual([...h.stored], paced);
  h.clock.at += IDENTITY_WORK_INTERVAL_MS;
  await h.store.identities.backfillWhenDue(h.store.docs);
  status = await h.store.identities.readStatus();
  assert.equal(status.evidence.examined, 1);
  assert.equal(status.evidence.selected, 1);
  assert.equal(status.evidence.unexamined, 0);
  assert.equal(h.stored.get(IDENTITY_BACKFILL_KEY).evidenceSources, 2);
  assert.equal(h.stored.get(IDENTITY_BACKFILL_KEY).evidenceDone, true);
  assert.equal(h.stored.get(IDENTITY_WORK_KEY).used, 40);
  assertPrivate(status.evidence);
});

function prependUnassociatedStarter(h) {
  const first = fixture.responses.seasonGames.dates
    .flatMap((day) => day.games)
    .find((row) => String(row.gamePk) < h.id);
  assert.ok(first);
  h.stored.get(nameRotationKey(2025, "PHI")).games.unshift({
    id: first.gamePk,
    date: first.officialDate,
  });
  h.stored.get(h.catalogKey).answer.data.dates.unshift({
    date: first.officialDate,
    games: [structuredClone(first)],
  });
}

test("an unassociated first starter resumes within its rotation to find the later typed game", async () => {
  const h = await createHarness();
  seedComplete(h);
  prependUnassociatedStarter(h);
  await h.store.identities.backfillWhenDue(h.store.docs);
  const pending = h.stored.get(IDENTITY_BACKFILL_KEY).evidenceCursor;
  assert.equal(pending.offset, 1);
  const first = await h.store.identities.readStatus();
  assert.equal(first.evidence.examined, 0);
  assert.ok(!JSON.stringify(first).includes(pending.token));
  h.clock.at += IDENTITY_WORK_INTERVAL_MS;
  h.stored.get("identity:entity:mlb:game:" + h.id).facts.season = 2025;
  await h.store.identities.backfillWhenDue(h.store.docs);
  const last = await h.store.identities.readStatus();
  assert.equal(last.evidence.classification, "inconsistent supported");
  assert.equal(last.evidence.selected, 1);
  assert.equal(last.evidence.examined, 1);
  assert.equal(last.evidence.absentAssociations, 0);
  assert.equal(last.evidence.unexamined, 1);
  assert.equal(last.evidenceSearch.attempts, 2);
  assert.equal(last.evidenceSearch.stopped, true);
  assert.equal(last.backfill.checkedDocuments, 999);
  assertPrivate(last.evidence);
});

test("continuation refuses changed retained inputs even when old publication metadata stays whole", async () => {
  for (const kind of ["rotation", "catalog", "capture", "revision", "checkpoint", "offset"]) {
    const h = await createHarness();
    seedComplete(h);
    prependUnassociatedStarter(h);
    await h.store.identities.backfillWhenDue(h.store.docs);
    if (kind === "rotation")
      h.stored.get(nameRotationKey(2025, "PHI")).games[0].date = "2025-01-01";
    if (kind === "catalog")
      h.stored.get(h.catalogKey).answer.data.dates[0].games[0].gameDate = "2026-01-01T18:00:00Z";
    if (kind === "capture") h.stored.get(h.catalogKey).answer.at -= 1;
    if (kind === "revision") h.stored.get(marker).revision += 1;
    if (kind === "checkpoint")
      h.stored.get(IDENTITY_BACKFILL_KEY).evidenceCursor.token = "private-bad-token";
    if (kind === "offset") h.stored.get(IDENTITY_BACKFILL_KEY).evidenceCursor.offset = 2;
    h.clock.at += IDENTITY_WORK_INTERVAL_MS;
    await h.store.identities.backfillWhenDue(h.store.docs);
    const status = await h.store.identities.readStatus();
    assert.equal(status.evidence.available, false, kind);
    assert.equal(
      status.evidence.reason,
      ["checkpoint", "offset"].includes(kind)
        ? "evidence_checkpoint_unavailable"
        : "evidence_inputs_changed",
      kind,
    );
    assert.equal(status.evidence.unresolved, null, kind);
    assert.equal(status.evidenceSearch.stopped, true, kind);
    assertPrivate(status.evidence);
  }
});

test("required and failed-source recovery work retain priority and diagnostic spending preserves headroom", async () => {
  for (const kind of ["budget", "failed", "missing", "entries", "conflicts", "internal"]) {
    const h = await createHarness();
    seedComplete(h);
    if (kind === "budget")
      h.stored.set(IDENTITY_WORK_KEY, {
        day: Math.floor(BASE_TIME / 86400000),
        used: EVIDENCE_ALLOWANCE_CEILING,
        nextAt: 0,
      });
    if (kind === "failed") {
      h.stored.set("identity:error:failed:private-source", 1);
      h.stored.get(IDENTITY_BACKFILL_KEY).retryAfter = BASE_TIME + 60000;
    }
    if (kind === "missing") h.stored.get(IDENTITY_BACKFILL_KEY).missingFacts = 1;
    if (kind === "entries") h.stored.get(IDENTITY_BACKFILL_KEY).missingEntries = 1;
    if (kind === "conflicts") h.stored.get(IDENTITY_BACKFILL_KEY).conflicts = 1;
    if (kind === "internal") h.stored.set(nameIdentityModeKey("mlb"), "internal");
    const before = structuredClone(h.stored.get(IDENTITY_WORK_KEY));
    await h.store.identities.backfillWhenDue(h.store.docs);
    assert.deepEqual(h.stored.get(IDENTITY_WORK_KEY), before, kind);
    assert.equal(h.stored.get(IDENTITY_BACKFILL_KEY).evidence, undefined, kind);
  }
});

function createMockAudit(callback) {
  const context = createDurableObjectContext();
  let at = BASE_TIME;
  context.stored.set(IDENTITY_BACKFILL_KEY, {
    version: IDENTITY_AUDIT_VERSION,
    coverageRevision: null,
    complete: true,
    phase: "vendors",
    checkedDocuments: 999,
  });
  const audit = createIdentityBackfill(
    context.ctx.storage,
    {
      lookup: {},
      isInternalMode: async () => false,
      describeSource: async () => null,
      hasFailedSources: async () => false,
      forgetSource: async () => false,
      registerObservations: async () => [],
      readEvidenceCohort: callback,
      evidenceUnavailable: describeUnavailableEvidence,
    },
    () => at,
  );
  return {
    ...context,
    audit,
    advance: () => {
      at += IDENTITY_WORK_INTERVAL_MS;
    },
  };
}

test("read-only evidence capability and hard read bound fail closed without leaking storage errors", async () => {
  let completed = 0;
  const h = createMockAudit(async (reader) => {
    assert.deepEqual(Object.keys(reader).sort(), ["get", "list"]);
    for (let i = 0; i < EVIDENCE_READ_LIMIT + 1; i++) {
      await reader.get("private-source");
      completed++;
    }
  });
  await h.audit.backfillWhenDue({});
  const body = (await h.audit.readStatus(0)).evidence;
  assert.equal(completed, EVIDENCE_READ_LIMIT);
  assert.equal(body.reason, "evidence_read_failed");
  assertPrivate(body);
  const before = structuredClone([...h.stored]);
  await h.audit.backfillWhenDue({});
  assert.deepEqual([...h.stored], before);
});

test("interrupted evidence keeps its reservation without publishing a partial receipt", async () => {
  let active = true;
  const h = createMockAudit(async () => {
    active = false;
    return { done: true, receipt: { available: true } };
  });
  const before = structuredClone(h.stored.get(IDENTITY_BACKFILL_KEY));
  await h.audit.backfillWhenDue({}, () => active);
  assert.deepEqual(h.stored.get(IDENTITY_BACKFILL_KEY), before);
  assert.equal(h.stored.get(IDENTITY_WORK_KEY).used, IDENTITY_WORK_PER_RUN);
  assert.equal((await h.audit.readStatus(0)).evidence.reason, "not_examined");
});

test("finite search stops after its source cap and never restarts a completed structural pass", async () => {
  let calls = 0;
  const h = createMockAudit(async () => {
    calls++;
    return {
      cursor: "rotations/2025-PHI",
      done: false,
      receipt: { available: false, populationComplete: false, acceptanceEstablished: false },
    };
  });
  for (let i = 0; i < EVIDENCE_SOURCE_LIMIT + 8; i++) {
    await h.audit.backfillWhenDue({});
    h.advance();
  }
  assert.equal(calls, EVIDENCE_SOURCE_LIMIT);
  assert.equal(h.stored.get(IDENTITY_WORK_KEY).used, EVIDENCE_SOURCE_LIMIT * IDENTITY_WORK_PER_RUN);
  assert.equal(h.stored.get(IDENTITY_BACKFILL_KEY).checkedDocuments, 999);
  assert.equal(h.stored.get(IDENTITY_BACKFILL_KEY).complete, true);
});

test("full recorded catalog, both source roles and remapped internal IDs preserve exact typed selection", async () => {
  const h = await createHarness();
  h.stored.get(h.catalogKey).answer.data = structuredClone(fixture.responses.seasonGames);
  assert.equal((await h.read()).classification, "coherent supported");
  h.stored.get(h.catalogKey).answer.data = {
    dates: [{ date: game.officialDate, games: [structuredClone(game)] }],
  };
  h.stored.get(h.catalogKey).answer.data.dates[0].games[0].teams.away.probablePitcher = {
    id: Number(h.id),
  };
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
  const body = await h.read();
  assert.equal(body.classification, "coherent supported");
  assert.equal(body.providerStarterObserved, true);
  assertPrivate(body);
});

test("missing game source and malformed rotation evidence remain explicit uncertainty", async () => {
  const h = await createHarness();
  h.stored.get(h.catalogKey).answer.data.dates[0].games[0].gamePk += 1;
  const body = await h.read();
  assert.equal(body.classification, "unresolved");
  assert.equal(body.unresolved, 1);
  const invalid = await createHarness();
  invalid.stored.get(nameRotationKey(2025, "PHI")).club = "ATL";
  assert.equal((await invalid.read()).reason, "rotation_evidence_unavailable");
});

test("November evidence follows the store current season rather than the calendar", async () => {
  const h = await createHarness();
  h.clock.at = Date.parse("2026-11-10T18:00:00Z");
  h.stored.set(CURRENT_SEASON_PATH, { season: 2027 });
  const body = await h.read();
  assert.deepEqual(body.source.requestedYears, [2025, 2026, 2027]);
  assert.deepEqual(body.source.availableYears, [2026]);
  assert.deepEqual(body.source.unavailableYears, [2025, 2027]);
  assert.equal(body.classification, "coherent supported");
});

test("source absence and obsolete coverage expose the policy's same unknown shape without collection", async () => {
  const h = await createHarness();
  const initial = (await h.store.identities.readStatus()).evidence;
  assert.ok(initial);
  assert.equal(initial.reason, "audit_obsolete");
  seedComplete(h);
  let body = (await h.store.identities.readStatus()).evidence;
  assert.equal(body.reason, "not_examined");
  assert.equal(body.selected, 0);
  assert.equal(body.unresolved, null);
  assertPrivate(body);
  h.stored.set(IDENTITY_COVERAGE_KEY, "private-changed-revision");
  body = (await h.store.identities.readStatus()).evidence;
  assert.equal(body.reason, "audit_obsolete");
  assertPrivate(body);
  assert.equal(h.stored.get(IDENTITY_WORK_KEY), undefined);
});

test("the evidence ceiling cannot block the normal required audit reservation", async () => {
  const h = await createHarness();
  seedComplete(h);
  h.stored.set(IDENTITY_WORK_KEY, {
    day: Math.floor(BASE_TIME / 86400000),
    used: EVIDENCE_ALLOWANCE_CEILING,
    nextAt: 0,
  });
  h.stored.get(IDENTITY_BACKFILL_KEY).complete = false;
  await h.store.identities.backfillWhenDue(h.store.docs);
  assert.equal(
    h.stored.get(IDENTITY_WORK_KEY).used,
    EVIDENCE_ALLOWANCE_CEILING + IDENTITY_WORK_PER_RUN,
  );
  assert.equal(h.stored.get(IDENTITY_BACKFILL_KEY).evidence, undefined);
});

test("a completed compatible pass resumes deferred evidence after allowance reset without replay", async () => {
  const h = await createHarness();
  seedComplete(h);
  h.stored.set(IDENTITY_WORK_KEY, {
    day: Math.floor(BASE_TIME / 86400000),
    used: EVIDENCE_ALLOWANCE_CEILING,
    nextAt: 0,
  });
  await h.store.identities.backfillWhenDue(h.store.docs);
  assert.equal(h.stored.get(IDENTITY_BACKFILL_KEY).evidence, undefined);
  h.clock.at += 86400000;
  await h.store.identities.backfillWhenDue(h.store.docs);
  assert.equal(h.stored.get(IDENTITY_BACKFILL_KEY).evidence.examined, 1);
  assert.equal(h.stored.get(IDENTITY_BACKFILL_KEY).checkedDocuments, 999);
  assert.equal(h.stored.get(IDENTITY_WORK_KEY).used, IDENTITY_WORK_PER_RUN);
});

test("three independently scoped retained catalogs fit the complete transaction read limit", async () => {
  const h = await createHarness();
  h.stored.set(CURRENT_SEASON_PATH, { season: 2027 });
  for (const year of [2025, 2027]) {
    const row = structuredClone(game);
    row.gamePk = 999000 + year;
    row.officialDate = year + "-08-01";
    row.gameDate = year + "-08-01T19:00:00Z";
    const key = nameStoredFeedKey(
      await nameFeedKey("seasonGames", listMlbRequests(year, BASE_TIME).seasonGames),
    );
    h.stored.set(key, {
      answer: { at: BASE_TIME - 1, data: { dates: [{ date: row.officialDate, games: [row] }] } },
    });
    h.stored.set("schedule-revisions/" + year, {
      edition: SCHEDULE_EDITION,
      revision: 1,
      isWhole: true,
    });
  }
  const body = await h.read();
  assert.deepEqual(body.source.availableYears, [2025, 2026, 2027]);
  assert.equal(body.examined, 1);
  assertPrivate(body);
});

test("a new required pass, version or revision wins the admission race", async () => {
  for (const kind of ["complete", "version", "revision"]) {
    const h = await createHarness();
    seedComplete(h);
    const transaction = h.ctx.storage.transaction;
    let raced = false;
    h.ctx.storage.transaction = (callback) =>
      transaction(async (inner) => {
        if (!raced) {
          raced = true;
          if (kind === "complete") h.stored.get(IDENTITY_BACKFILL_KEY).complete = false;
          if (kind === "version") h.stored.get(IDENTITY_BACKFILL_KEY).version = 3;
          if (kind === "revision") h.stored.set(IDENTITY_COVERAGE_KEY, "private-new-revision");
        }
        return callback(inner);
      });
    await h.store.identities.backfillWhenDue(h.store.docs);
    assert.equal(h.stored.get(IDENTITY_WORK_KEY), undefined, kind);
    assert.equal(h.stored.get(IDENTITY_BACKFILL_KEY).evidence, undefined, kind);
  }
});

test("malformed admission counters are not reset or spent by optional evidence", async () => {
  for (const patch of [
    { day: "unknown" },
    { day: -1 },
    { day: Math.floor(BASE_TIME / 86400000) + 1 },
    { used: -1 },
    { used: Number.NaN },
    { nextAt: -1 },
    { nextAt: Number.NaN },
  ]) {
    const h = await createHarness();
    seedComplete(h);
    const budget = { day: Math.floor(BASE_TIME / 86400000), used: 0, nextAt: 0, ...patch };
    h.stored.set(IDENTITY_WORK_KEY, budget);
    await h.store.identities.backfillWhenDue(h.store.docs);
    assert.deepEqual(h.stored.get(IDENTITY_WORK_KEY), budget);
    assert.equal(h.stored.get(IDENTITY_BACKFILL_KEY).evidence, undefined);
  }
  const h = await createHarness();
  seedComplete(h);
  h.stored.get(IDENTITY_BACKFILL_KEY).evidenceSources = EVIDENCE_SOURCE_LIMIT;
  await h.store.identities.backfillWhenDue(h.store.docs);
  assert.equal(h.stored.get(IDENTITY_WORK_KEY), undefined);
});
