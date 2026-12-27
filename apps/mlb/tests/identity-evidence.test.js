import test, { after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import worker from "../worker/src/index.js";
import { SeasonStore } from "../worker/src/store.js";
import { identityPolicy } from "../worker/src/identity-policy.js";
import { FIRST_SEASON, isCalendarDay, readDateParam } from "../worker/src/mlb.js";
import { LAST_SEASON } from "../../../shared/worker/seasons.js";
import { createSnapshotLoader } from "../worker/src/snapshot.js";
import {
  readEvidenceCohort,
  EVIDENCE_VERSION,
  MAX_EVIDENCE_ROTATIONS,
} from "../worker/src/identity-evidence.js";
import {
  readCatalog,
  MAX_CATALOG_BYTES,
  MAX_CATALOG_GAMES,
  MAX_ROTATION_ROWS,
  MAX_SEASON_STARTERS,
  readCatalogStarters,
} from "../worker/src/adapters/identity-evidence.js";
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
  IDENTITY_EVIDENCE_REVISION_KEY,
  IDENTITY_EVIDENCE_WRITER_KEY,
  IDENTITY_WORK_KEY,
  IDENTITY_COVERAGE_KEY,
  nameIdentityModeKey,
} from "../../../shared/worker/identity.js";
import {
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
import { SCHEDULE_KEY } from "../../../shared/worker/background-job.js";
import { createSeasonStore } from "../../../shared/worker/season-store.js";
import { createIdentityDocuments } from "../../../shared/worker/identity-documents.js";
import { nameProvenanceKey } from "../../../shared/worker/part-provenance.js";
import { LEAGUE } from "../../../tests/league-store.js";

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

const nameCatalogKey = async (year) =>
  nameStoredFeedKey(await nameFeedKey("seasonGames", listMlbRequests(year, BASE_TIME).seasonGames));

function nameStarters(row, starters) {
  const { away, home } = row.teams;
  return {
    ...structuredClone(row),
    teams: {
      away: { ...away, probablePitcher: starters[0] && { id: starters[0] } },
      home: { ...home, probablePitcher: starters[1] && { id: starters[1] } },
    },
  };
}

function createSeasonGame(year, starters = [], index = 0) {
  const officialDate = `${year}-06-01`;
  return {
    ...nameStarters(game, starters),
    gamePk: year * 100 + index,
    season: String(year),
    officialDate,
    gameDate: `${officialDate}T18:00:00Z`,
  };
}

async function seedCatalog(stored, year, games = [createSeasonGame(year)]) {
  stored.set(await nameCatalogKey(year), {
    answer: {
      at: BASE_TIME - 1000,
      data: { dates: games.map((row) => ({ date: row.officialDate, games: [row] })) },
    },
  });
  stored.set(`schedule-revisions/${year}`, {
    edition: SCHEDULE_EDITION,
    revision: 1,
    isWhole: true,
  });
}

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
  const catalogKey = await nameCatalogKey(fixture.season);
  for (const year of [2023, 2024, 2025]) await seedCatalog(context.stored, year);
  await seedCatalog(context.stored, fixture.season, [nameStarters(game, [])]);
  context.stored.set(CURRENT_SEASON_PATH, { season: fixture.season });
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
  let readingEvidence = false;
  const get = context.ctx.storage.get;
  context.ctx.storage.get = async (key) => {
    assert.ok(
      !readingEvidence || (key !== catalogKey && key !== marker && !key.startsWith("rotations/")),
      "Evidence reads stay inside the audit transaction",
    );
    return get(key);
  };
  const list = context.ctx.storage.list;
  context.ctx.storage.list = async (query) => {
    if (readingEvidence)
      assert.notEqual(
        query.prefix,
        "rotations/",
        "Rotation reads stay inside the audit transaction",
      );
    return list(query);
  };
  const readStep = async (cursor = "") => {
    readingEvidence = true;
    try {
      return await context.ctx.storage.transaction(async (transaction) => {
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
          cursor,
          clock.at,
        );
        assert.ok(reads <= EVIDENCE_READ_LIMIT);
        return result;
      });
    } finally {
      readingEvidence = false;
    }
  };
  const read = async () => {
    let cursor = "";
    for (let count = 0; count < 2000; count++) {
      const result = await readStep(cursor);
      if (result.done) return result.receipt;
      cursor = result.cursor;
    }
    assert.fail("Fixture census must finish");
  };
  return { ...context, clock, store, entry, id, catalogKey, read, readStep };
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

async function readUntil(h, isReached) {
  let step = await h.readStep();
  while (!isReached(step.cursor)) {
    assert.ok(!step.done, "The census ended before the step the test waits for");
    step = await h.readStep(step.cursor);
  }
  return step;
}

const readToStage = (h, stage) => readUntil(h, (cursor) => cursor.stage === stage);

async function finishEvidence(h, maximum = 500) {
  for (let count = 0; count < maximum; count++) {
    await h.store.identities.backfillWhenDue(h.store.docs);
    const status = await h.store.identities.readStatus();
    if (status.evidenceSearch.stopped) return status;
    const work = h.stored.get(IDENTITY_WORK_KEY);
    h.clock.at =
      work?.used >= EVIDENCE_ALLOWANCE_CEILING
        ? (Math.floor(h.clock.at / 86400000) + 1) * 86400000
        : h.clock.at + IDENTITY_WORK_INTERVAL_MS;
  }
  assert.fail("Fixture evidence work must finish");
}

async function seedOutsideAssociations(h) {
  const past = JSON.parse(
    readFileSync(new URL("./fixtures/2025-final.json", import.meta.url), "utf8"),
  );
  const present = new Set(
    fixture.responses.seasonGames.dates
      .flatMap((day) => day.games)
      .map((row) => String(row.gamePk)),
  );
  const games = [
    ...new Map(
      past.responses.postseason.dates
        .flatMap((day) => day.games)
        .filter((row) => !present.has(String(row.gamePk)))
        .map((row) => [String(row.gamePk), row]),
    ).values(),
  ].slice(0, 2);
  assert.equal(games.length, 2);
  await h.store.identities.lookup.save(
    games.map((row) => ({
      type: "game",
      vendor: "mlb",
      vendorId: String(row.gamePk),
      internalId: String(row.gamePk),
      facts: { season: 2023, date: row.officialDate },
      evidence: { method: "existing-id" },
    })),
  );
  h.stored.set(nameRotationKey(2024, "ATL"), {
    club: "ATL",
    games: games.map((row) => ({ id: row.gamePk })),
  });
  return games;
}

test("a full retained population preserves the same-number game, mappings and user records", async () => {
  const h = await createHarness();
  const before = structuredClone([...h.stored]);
  const body = await h.read();
  assert.equal(body.scope, "retained_starter_number_memberships");
  assert.equal(body.populationTotal, 1);
  assert.equal(body.visited, 1);
  assert.equal(body.selected, 1);
  assert.equal(body.examined, 1);
  assert.equal(body.coherent, 1);
  assert.equal(body.unresolved, 0);
  assert.equal(body.unexamined, 0);
  assert.equal(body.populationComplete, true);
  assert.equal(body.scopeVerified, true);
  assertPrivate(body);
  assert.deepEqual([...h.stored], before);
  assert.equal(networkCalls, 0);
  assert.equal(identityPolicy.storeIdMode, undefined);
  assert.equal(identityPolicy.nativeIdMode, undefined);
});

test("two omitted typed associations remain unresolved beside a later coherent sample", async () => {
  const h = await createHarness();
  await seedOutsideAssociations(h);
  const before = structuredClone([...h.stored]);
  const body = await h.read();
  assert.equal(body.rotationDocuments, 2);
  assert.equal(body.populationTotal, 3);
  assert.equal(body.selected, 3);
  assert.equal(body.examined, 3);
  assert.equal(body.coherent, 1);
  assert.equal(body.unresolved, 2);
  assert.equal(body.populationComplete, true);
  assert.equal(body.scopeVerified, false);
  assert.deepEqual(
    body.groups.find((row) => row.reason === "independent_identity_unavailable"),
    { classification: "unresolved", reason: "independent_identity_unavailable", count: 2 },
  );
  assertPrivate(body);
  assert.deepEqual([...h.stored], before);
});

test("an early rotation-local catalog miss cannot hide a later usable source", async () => {
  const h = await createHarness();
  const past = await seedOutsideAssociations(h);
  h.stored.set(nameRotationKey(2024, "ATL"), { club: "ATL", games: [{ id: past[0].gamePk }] });
  const rotation = h.stored.get(nameRotationKey(2025, "PHI"));
  h.stored.delete(nameRotationKey(2025, "PHI"));
  h.stored.set(nameRotationKey(2026, "PHI"), rotation);
  h.stored.delete(await nameCatalogKey(2025));
  h.stored.set(CURRENT_SEASON_PATH, { season: 2027 });
  const body = await h.read();
  assert.deepEqual(body.source.requestedYears, [2024, 2025, 2026, 2027]);
  assert.deepEqual(body.source.availableYears, [2024, 2026]);
  assert.equal(body.examined, 2);
  assert.equal(body.unresolved, 1);
  assert.equal(body.coherent, 1);
  assert.equal(body.populationComplete, true);
  assert.equal(body.scopeVerified, false);
});

test("independent scope never selects by incorrect retained season, date or matchup", async () => {
  const h = await createHarness({ season: 2025, date: "2025-06-01", away: "NYM" });
  h.stored.set(CURRENT_SEASON_PATH, { season: 2027 });
  const rotation = h.stored.get(nameRotationKey(2025, "PHI"));
  h.stored.delete(nameRotationKey(2025, "PHI"));
  h.stored.set(nameRotationKey(2024, "PHI"), rotation);
  h.stored.set(nameRotationKey(2026, "ATL"), { club: "ATL", games: [{ id: 1 }] });
  const body = await h.read();
  assert.equal(body.selected, 1);
  assert.equal(body.inconsistent, 1);
  assert.equal(body.unresolved, 1);
  assert.equal(body.scopeVerified, false);
  assert.ok(body.source.requestedYears.includes(2026));
});

test("missing, failed, incomplete or unmarked sources remain unresolved without writes", async () => {
  for (const kind of [
    "missing",
    "empty",
    "malformed",
    "future",
    "oversized",
    "marker",
    "partial",
    "failed",
  ]) {
    const h = await createHarness();
    if (kind === "missing") h.stored.delete(h.catalogKey);
    if (kind === "empty") h.stored.get(h.catalogKey).answer.data.dates = [];
    if (kind === "malformed")
      delete h.stored.get(h.catalogKey).answer.data.dates[0].games[0].officialDate;
    if (kind === "future") h.stored.get(h.catalogKey).answer.at = BASE_TIME + 1;
    if (kind === "oversized")
      h.stored.get(h.catalogKey).answer.data.extra = "x".repeat(MAX_CATALOG_BYTES + 1);
    if (kind === "marker") h.stored.delete(marker);
    if (kind === "partial") h.stored.get(marker).isWhole = false;
    if (kind === "failed") {
      h.stored.get(h.catalogKey).failedAt = BASE_TIME;
      h.stored.get(h.catalogKey).reason = "private-failure-detail";
    }
    const before = structuredClone([...h.stored]);
    const body = await h.read();
    assert.equal(body.selected, 1, kind);
    assert.equal(body.examined, 1, kind);
    assert.equal(body.unresolved, 1, kind);
    assert.equal(body.scopeVerified, false, kind);
    assertPrivate(body);
    assert.deepEqual([...h.stored], before, kind);
  }
});

test("an already completed v6 audit resumes the population without structural replay", async () => {
  const h = await createHarness();
  seedComplete(h);
  const progress = structuredClone(h.stored.get(IDENTITY_BACKFILL_KEY));
  const entry = structuredClone(await h.store.identities.lookup.readEntry("game", h.id));
  const status = await finishEvidence(h);
  assert.equal(status.evidence.scopeVerified, true);
  assert.equal(status.backfill.checkedDocuments, progress.checkedDocuments);
  assert.equal(status.backfill.checkpoint.savedAt, progress.savedAt);
  assert.equal(status.backfill.checkpoint.phase, progress.phase);
  assert.equal(h.stored.get(IDENTITY_BACKFILL_KEY).evidenceVersion, EVIDENCE_VERSION);
  assert.deepEqual(await h.store.identities.lookup.readEntry("game", h.id), entry);
  const before = structuredClone([...h.stored]);
  h.clock.at += IDENTITY_WORK_INTERVAL_MS;
  await h.store.identities.backfillWhenDue(h.store.docs);
  assert.deepEqual([...h.stored], before);
});

test("a durable population resumes beyond the shared sample limit and daily slice without replay", async () => {
  const h = await createHarness();
  for (let year = 1995; year < 2040; year++) {
    h.stored.set(nameRotationKey(year, "ATL"), { club: "ATL", games: [{ id: 1 }] });
    if (year !== fixture.season) await seedCatalog(h.stored, year);
  }
  h.stored.set(CURRENT_SEASON_PATH, { season: 2040 });
  seedComplete(h);
  let status;
  for (let count = 0; count < EVIDENCE_ALLOWANCE_CEILING / IDENTITY_WORK_PER_RUN; count++) {
    await h.store.identities.backfillWhenDue(h.store.docs);
    h.clock.at += IDENTITY_WORK_INTERVAL_MS;
  }
  status = await h.store.identities.readStatus();
  assert.equal(h.stored.get(IDENTITY_WORK_KEY).used, EVIDENCE_ALLOWANCE_CEILING);
  assert.equal(status.evidenceSearch.stopped, false);
  assert.ok(status.evidenceSearch.attempts > EVIDENCE_SOURCE_LIMIT);
  const paused = structuredClone(h.stored.get(IDENTITY_BACKFILL_KEY));
  await h.store.identities.backfillWhenDue(h.store.docs);
  assert.deepEqual(h.stored.get(IDENTITY_BACKFILL_KEY), paused);
  h.clock.at = (Math.floor(h.clock.at / 86400000) + 1) * 86400000;
  status = await finishEvidence(h);
  assert.equal(status.evidence.populationComplete, true);
  assert.equal(status.evidence.scopeVerified, true);
  assert.equal(status.backfill.checkedDocuments, 999);
  assert.ok(status.evidenceSearch.attempts > EVIDENCE_ALLOWANCE_CEILING / IDENTITY_WORK_PER_RUN);
});

test("pacing and cancellation never duplicate or publish half an admitted step", async () => {
  const h = await createHarness();
  seedComplete(h);
  await h.store.identities.backfillWhenDue(h.store.docs);
  const saved = structuredClone([...h.stored]);
  await h.store.identities.backfillWhenDue(h.store.docs);
  assert.deepEqual([...h.stored], saved);
  h.clock.at += IDENTITY_WORK_INTERVAL_MS;
  let checks = 0;
  await h.store.identities.backfillWhenDue(h.store.docs, () => ++checks < 4);
  const status = await h.store.identities.readStatus();
  assert.equal(status.evidenceSearch.attempts, 1);
});

async function assertInvalidates(h, change) {
  seedComplete(h);
  await finishEvidence(h);
  const generation = h.stored.get(IDENTITY_EVIDENCE_REVISION_KEY);
  await change();
  assert.notEqual(h.stored.get(IDENTITY_EVIDENCE_REVISION_KEY), generation);
  const status = await h.store.identities.readStatus();
  assert.equal(status.evidence.scopeVerified, false);
  assert.equal(status.evidence.populationComplete, false);
  assert.equal(status.evidenceSearch.attempts, 0);
  assertPrivate(status.evidence);
}

test("populated ledger facts invalidate a completed proof without changing mapping targets", async () => {
  const h = await createHarness();
  const before = await h.store.identities.lookup.read("game", "mlb", h.id);
  await assertInvalidates(h, () =>
    h.store.identities.lookup.save([
      {
        type: "game",
        vendor: "mlb",
        vendorId: h.id,
        internalId: h.id,
        facts: { date: "2025-06-01" },
        evidence: { method: "existing-id" },
      },
    ]),
  );
  assert.equal(await h.store.identities.lookup.read("game", "mlb", h.id), before);
  h.clock.at += IDENTITY_WORK_INTERVAL_MS;
  const status = await finishEvidence(h);
  assert.equal(status.evidence.unresolved, 1);
});

test("source changes and membership changes invalidate completed proof through actual writers", async () => {
  for (const kind of ["catalog", "marker", "rotation", "added", "removed", "current"]) {
    const h = await createHarness();
    await assertInvalidates(h, async () => {
      if (kind === "catalog") {
        const record = structuredClone(h.stored.get(h.catalogKey));
        record.answer.data.dates[0].games[0].officialDate = "2026-09-28";
        await h.store.identities.writeEvidenceSource(h.catalogKey, record);
      }
      if (kind === "marker")
        await h.store.docs.write(marker, { ...h.stored.get(marker), isWhole: false });
      if (kind === "rotation")
        await h.store.docs.write(nameRotationKey(2025, "PHI"), {
          ...h.stored.get(nameRotationKey(2025, "PHI")),
          extra: true,
        });
      if (kind === "added")
        await h.store.docs.write(nameRotationKey(2024, "ATL"), { club: "ATL", games: [{ id: 1 }] });
      if (kind === "removed") await h.store.docs.remove(nameRotationKey(2025, "PHI"));
      if (kind === "current") await h.store.docs.write(CURRENT_SEASON_PATH, { season: 2027 });
    });
  }
});

test("unchanged source refresh and idempotent association writes preserve the proof", async () => {
  const h = await createHarness();
  seedComplete(h);
  await finishEvidence(h);
  const generation = h.stored.get(IDENTITY_EVIDENCE_REVISION_KEY);
  const record = structuredClone(h.stored.get(h.catalogKey));
  record.answer.at = h.clock.at;
  await h.store.identities.writeEvidenceSource(h.catalogKey, record);
  await h.store.identities.lookup.save([
    {
      type: "game",
      vendor: "mlb",
      vendorId: h.id,
      internalId: h.id,
      facts: h.entry.facts,
      evidence: { method: "existing-id" },
    },
  ]);
  assert.equal(h.stored.get(IDENTITY_EVIDENCE_REVISION_KEY), generation);
  assert.equal((await h.store.identities.readStatus()).evidence.scopeVerified, true);
});

test("mixed source inputs during continuation restart only the optional population", async () => {
  const h = await createHarness();
  seedComplete(h);
  for (let count = 0; count < 3; count++) {
    await h.store.identities.backfillWhenDue(h.store.docs);
    h.clock.at += IDENTITY_WORK_INTERVAL_MS;
  }
  const prior = await h.store.identities.readStatus();
  assert.ok(prior.evidenceSearch.attempts > 0);
  const record = structuredClone(h.stored.get(h.catalogKey));
  record.failedAt = h.clock.at;
  await h.store.identities.writeEvidenceSource(h.catalogKey, record);
  await h.store.identities.backfillWhenDue(h.store.docs);
  const status = await h.store.identities.readStatus();
  assert.equal(status.evidenceSearch.attempts, 1);
  assert.equal(status.evidence.phase, "starters");
  assert.equal(status.evidence.examined, 0);
  assert.equal(status.backfill.checkedDocuments, 999);
});

test("invalid cursors, unknown groups and malformed source scope cannot expose private values", async () => {
  const h = await createHarness();
  const first = await h.readStep();
  for (const mutate of [
    (cursor) => (cursor.stage = "private-stage"),
    (cursor) => (cursor.years = ["private-year"]),
    (cursor) => cursor.years.push(LAST_SEASON + 1),
    (cursor) => (cursor.counts.visited = -1),
    (cursor) =>
      (cursor.groups = [{ classification: "private-detail", reason: "private-source", count: 1 }]),
    (cursor) => (cursor.source = { key: "private-key", year: null, offset: 0, digest: "bad" }),
    (cursor) => (cursor.starterYears = [LAST_SEASON]),
    (cursor) => (cursor.pendingStarterYears = ["private-year"]),
    (cursor) => (cursor.pendingStarterYears = [2026]),
    (cursor) => (cursor.unavailableStarterYears = [2026]),
  ]) {
    const cursor = structuredClone(first.cursor);
    mutate(cursor);
    const result = await h.readStep(cursor);
    assert.equal(result.done, true);
    assert.equal(result.receipt.reason, "evidence_checkpoint_unavailable");
    assert.equal(result.receipt.unresolved, null);
    assertPrivate(result.receipt);
  }
});

test("invalid retained rotations and empty populations never become clean semantic coverage", async () => {
  for (const kind of ["missing", "malformed", "future"]) {
    const h = await createHarness();
    const key = nameRotationKey(2025, "PHI");
    if (kind === "missing") h.stored.delete(key);
    if (kind === "malformed") h.stored.get(key).club = "ATL";
    if (kind === "future") {
      h.stored.set(nameRotationKey(2030, "PHI"), h.stored.get(key));
      h.stored.delete(key);
    }
    const body = await h.read();
    assert.equal(body.scopeVerified, false, kind);
    assertPrivate(body);
  }
});

test("mismatched typed entries remain unresolved and preserve existing records", async () => {
  for (const patch of [
    { league: "wnba" },
    { type: "player" },
    { id: "different" },
    { vendors: { mlb: "different" } },
  ]) {
    const h = await createHarness();
    Object.assign(h.stored.get("identity:entity:mlb:game:" + h.id), patch);
    const before = structuredClone([...h.stored]);
    const body = await h.read();
    assert.equal(body.unresolved, 1);
    assert.equal(body.scopeVerified, false);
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
  assert.equal(body.coherent, 1);
  assert.equal(body.scopeVerified, true);
  assert.deepEqual(body.source.availableYears, [2025, 2026]);
  assertPrivate(body);
  assert.deepEqual([...h.stored], before);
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

test("health and shared-cookie requests can only read the retained receipt", async () => {
  const h = await createHarness();
  seedComplete(h);
  await finishEvidence(h);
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

test("malformed retained catalogs cannot establish independent game evidence", () => {
  const path = listMlbRequests(fixture.season, BASE_TIME).seasonGames;
  for (const kind of [
    "day",
    "calendar",
    "extended-calendar",
    "impossible-calendar",
    "game-date-type",
    "game-date-value",
    "negative-time",
    "other-sport",
    "normalized-season",
  ]) {
    const record = {
      answer: {
        at: BASE_TIME - 1,
        data: { dates: [{ date: game.officialDate, games: [structuredClone(game)] }] },
      },
    };
    let request = path;
    const day = record.answer.data.dates[0];
    const row = day.games[0];
    if (kind === "day") day.date = "not-a-day";
    if (kind === "calendar") day.date = "2026-02-30";
    if (kind === "extended-calendar") day.date = "+010000-01";
    if (kind === "impossible-calendar") day.date = "2026-99-99";
    if (kind === "game-date-type") row.gameDate = 123;
    if (kind === "game-date-value") row.gameDate = "not-an-instant";
    if (kind === "negative-time") record.answer.at = -1;
    if (kind === "other-sport") request = path.replace("sportId=1", "sportId=11");
    if (kind === "normalized-season") {
      delete row.season;
      row.officialDate = "2025-10-01";
      row.gameDate = "2025-10-01T18:00:00Z";
    }
    assert.equal(readCatalog(record, BASE_TIME, request, fixture.season), null, kind);
  }
});

test("rotation and catalog row caps refuse oversized work independently of the byte cap", async () => {
  const h = await createHarness();
  const rotation = h.stored.get(nameRotationKey(2025, "PHI"));
  rotation.games = Array.from({ length: MAX_ROTATION_ROWS + 1 }, () => ({ id: Number(h.id) }));
  assert.equal((await h.read()).reason, "rotation_evidence_unavailable");
  const row = {
    gamePk: 1,
    gameType: "R",
    gameDate: "2026-01-01T18:00:00Z",
    officialDate: "2026-01-01",
    teams: { away: { team: { id: 143 } }, home: { team: { id: 144 } } },
  };
  const data = {
    dates: [
      { date: row.officialDate, games: Array.from({ length: MAX_CATALOG_GAMES + 1 }, () => row) },
    ],
  };
  assert.ok(new TextEncoder().encode(JSON.stringify(data)).byteLength < MAX_CATALOG_BYTES);
  const record = { answer: { at: BASE_TIME - 1, data } };
  assert.ok(
    readCatalog(record, BASE_TIME, listMlbRequests(2026, BASE_TIME).seasonGames, 2026) === null,
    "The row cap rejects the oversized catalog",
  );
});

test("route dates and retained catalog dates use the same real-day validity rule", () => {
  for (const date of [
    `${FIRST_SEASON}-01-01`,
    "2000-02-29",
    "2024-02-29",
    "2026-12-31",
    `${LAST_SEASON}-12-31`,
  ]) {
    assert.equal(isCalendarDay(date), true);
    assert.equal(readDateParam(new URLSearchParams({ date })), date);
  }
  for (const date of ["", "2026-02-30", "2026-99-99", "+010000-01", "2026-1-1", "2026-02-29"]) {
    assert.equal(isCalendarDay(date), false);
    assert.equal(readDateParam(new URLSearchParams({ date })), null);
    const record = { answer: { at: BASE_TIME - 1, data: { dates: [{ date, games: [game] }] } } };
    assert.equal(
      readCatalog(record, BASE_TIME, listMlbRequests(2026, BASE_TIME).seasonGames, 2026),
      null,
    );
  }
  for (const date of ["0000-01-01", `${FIRST_SEASON - 1}-12-31`, `${LAST_SEASON + 1}-01-01`]) {
    assert.equal(isCalendarDay(date), true);
    assert.equal(readDateParam(new URLSearchParams({ date })), null);
  }
});

test("source revision failure rolls back source and ledger writes with user records preserved", async () => {
  for (const kind of ["source", "ledger"]) {
    const h = await createHarness();
    seedComplete(h);
    await finishEvidence(h);
    const before = structuredClone([...h.stored]);
    const transact = h.ctx.storage.transaction;
    h.ctx.storage.transaction = (change) =>
      transact((transaction) =>
        change({
          ...transaction,
          put: async (key, value) => {
            if (key === IDENTITY_EVIDENCE_REVISION_KEY) throw new Error("Metadata write failed");
            return transaction.put(key, value);
          },
        }),
      );
    const action =
      kind === "source"
        ? () =>
            h.store.identities.writeEvidenceSource(h.catalogKey, {
              answer: { at: h.clock.at, data: { dates: [] } },
            })
        : () =>
            h.store.identities.lookup.save([
              {
                type: "game",
                vendor: "mlb",
                vendorId: h.id,
                internalId: h.id,
                facts: { date: "2025-06-01" },
                evidence: { method: "existing-id" },
              },
            ]);
    await assert.rejects(action, /Metadata write failed/);
    assert.deepEqual([...h.stored], before);
  }
});

test("game changes mark one revision per transaction while player-only work marks none", async () => {
  const h = await createHarness();
  const transact = h.ctx.storage.transaction;
  let revisions = 0;
  h.ctx.storage.transaction = (change) =>
    transact((transaction) =>
      change({
        ...transaction,
        put: async (key, value) => {
          if (key === IDENTITY_EVIDENCE_REVISION_KEY) revisions++;
          return transaction.put(key, value);
        },
      }),
    );
  await h.store.identities.lookup.save([
    {
      type: "game",
      vendor: "mlb",
      vendorId: h.id,
      internalId: h.id,
      facts: { date: "2025-06-01" },
      evidence: { method: "existing-id" },
    },
    {
      type: "game",
      vendor: "mlb",
      vendorId: "123",
      internalId: "123",
      facts: { season: 2026 },
      evidence: { method: "existing-id" },
    },
  ]);
  assert.equal(revisions, 1);
  await h.store.identities.lookup.save([
    {
      type: "player",
      vendor: "mlb",
      vendorId: "456",
      internalId: "456",
      facts: { name: "Example Player" },
      evidence: { method: "existing-id" },
    },
  ]);
  assert.equal(revisions, 1);
});

test("the production snapshot-loader storage path invalidates catalog evidence", async () => {
  const h = await createHarness();
  seedComplete(h);
  await finishEvidence(h);
  await h.store.identities.writeEvidenceSource(h.catalogKey, undefined);
  const generation = h.stored.get(IDENTITY_EVIDENCE_REVISION_KEY);
  const captured = JSON.parse(
    readFileSync(new URL("./fixtures/2026-09-24-evening.json", import.meta.url), "utf8"),
  );
  captured.responses.seasonGames = fixture.responses.seasonGames;
  const paths = listMlbRequests(2026, Date.now());
  const load = h.store.createLoadSnapshot(async (input) => {
    const url = new URL(input);
    const name = Object.keys(paths).find((name) => paths[name] === url.pathname + url.search);
    return Response.json(name ? captured.responses[name] : { people: [] });
  });
  await load(2026, { verify: true });
  assert.notEqual(h.stored.get(IDENTITY_EVIDENCE_REVISION_KEY), generation);
  assert.equal((await h.store.identities.readStatus()).evidence.scopeVerified, false);
});

test("catalog removal invalidates a complete receipt without source repair", async () => {
  const h = await createHarness();
  await assertInvalidates(h, () => h.store.identities.writeEvidenceSource(h.catalogKey, undefined));
  assert.equal(h.stored.has(h.catalogKey), false);
  h.clock.at += IDENTITY_WORK_INTERVAL_MS;
  assert.equal((await finishEvidence(h)).evidence.unresolved, 1);
});

test("a remapped internal ID retains the exact typed association", async () => {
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
  const before = structuredClone([...h.stored]);
  const body = await h.read();
  assert.equal(body.coherent, 1);
  assert.equal(body.scopeVerified, true);
  assert.deepEqual([...h.stored], before);
});

test("contradictory independent catalogs remain unresolved across catalog batches", async () => {
  const h = await createHarness();
  h.stored.set(nameRotationKey(2023, "ATL"), { club: "ATL", games: [{ id: 1 }] });
  const alternate = structuredClone(game);
  alternate.officialDate = "2024-09-29";
  alternate.gameDate = "2024-09-29T18:00:00Z";
  alternate.season = 2024;
  const path = listMlbRequests(2024, h.clock.at).seasonGames;
  const key = nameStoredFeedKey(await nameFeedKey("seasonGames", path));
  h.stored.set(key, {
    answer: {
      at: BASE_TIME - 1,
      data: { dates: [{ date: alternate.officialDate, games: [alternate] }] },
    },
  });
  h.stored.set("schedule-revisions/2024", {
    edition: SCHEDULE_EDITION,
    revision: 1,
    isWhole: true,
  });
  const body = await h.read();
  assert.equal(body.unresolved, 1);
  assert.equal(body.coherent, 0);
  assert.equal(body.scopeVerified, false);
  assert.equal(body.groups[0].reason, "conflicting_provider_records");
});

test("transient read failure retains only committed progress and resumes at normal pacing", async () => {
  const h = await createHarness();
  seedComplete(h);
  for (let count = 0; count < 2; count++) {
    await h.store.identities.backfillWhenDue(h.store.docs);
    h.clock.at += IDENTITY_WORK_INTERVAL_MS;
  }
  const before = structuredClone(h.stored.get(IDENTITY_BACKFILL_KEY).evidenceCursor);
  const transact = h.ctx.storage.transaction;
  let failed = false;
  h.ctx.storage.transaction = (change) =>
    transact((transaction) =>
      change({
        ...transaction,
        list: async (query) => {
          if (!failed && query.prefix === "rotations/") {
            failed = true;
            throw new Error("Temporary read failure");
          }
          return transaction.list(query);
        },
      }),
    );
  await h.store.identities.backfillWhenDue(h.store.docs);
  let status = await h.store.identities.readStatus();
  assert.equal(status.evidence.reason, "evidence_read_failed");
  assert.equal(status.evidenceSearch.stopped, false);
  assert.deepEqual(h.stored.get(IDENTITY_BACKFILL_KEY).evidenceCursor, before);
  h.clock.at += IDENTITY_WORK_INTERVAL_MS;
  status = await finishEvidence(h);
  assert.equal(status.evidence.scopeVerified, true);
});

test("the full population source bound cannot masquerade as complete coverage", async () => {
  const h = await createHarness();
  for (let index = 0; index < MAX_EVIDENCE_ROTATIONS + 1; index++)
    h.stored.set(nameRotationKey(2000 + index, "ATL"), { club: "ATL", games: [{ id: 1 }] });
  const body = await h.read();
  assert.equal(body.reason, "rotation_population_limit");
  assert.equal(body.populationComplete, false);
  assert.equal(body.scopeVerified, false);
  assert.equal(body.unresolved, null);
  assertPrivate(body);
});

test("independent catalog batches fit the read bound when every source year is present", async () => {
  const h = await createHarness();
  h.stored.set(CURRENT_SEASON_PATH, { season: 2027 });
  h.stored.set(nameRotationKey(2023, "ATL"), { club: "ATL", games: [{ id: 1 }] });
  await seedCatalog(h.stored, 2027);
  const body = await h.read();
  assert.deepEqual(body.source.availableYears, [2023, 2024, 2025, 2026, 2027]);
  assert.equal(body.coherent, 1);
  assert.equal(body.scopeVerified, true);
});

test("malformed pending comparisons fail closed before publishing cursor values", async () => {
  const h = await createHarness();
  const step = await readToStage(h, "catalogs");
  for (const mutate of [
    (cursor) =>
      (cursor.pending.chosen = {
        signature: "0".repeat(64),
        outcome: { classification: "private-candidate", reason: "private-source" },
      }),
    (cursor) => (cursor.pending.factsDigest = "private-facts"),
    (cursor) => (cursor.pending.id = "private-id"),
    (cursor) => (cursor.source.offset = 100),
    (cursor) => (cursor.counts.selected = 0),
  ]) {
    const cursor = structuredClone(step.cursor);
    mutate(cursor);
    const result = await h.readStep(cursor);
    assert.equal(result.done, true);
    assert.equal(result.receipt.populationComplete, false);
    assert.equal(result.receipt.scopeVerified, false);
    assertPrivate(result.receipt);
  }
});

test("a non-admitted competition cannot make a typed association clean", async () => {
  const h = await createHarness();
  h.stored.get(h.catalogKey).answer.data.dates[0].games[0].gameType = "S";
  const body = await h.read();
  assert.equal(body.selected, 1);
  assert.equal(body.unresolved, 1);
  assert.equal(body.scopeVerified, false);
  assertPrivate(body);
});

test("simultaneous due calls commit one paced step", async () => {
  const h = await createHarness();
  seedComplete(h);
  await Promise.all([
    h.store.identities.backfillWhenDue(h.store.docs),
    h.store.identities.backfillWhenDue(h.store.docs),
  ]);
  const status = await h.store.identities.readStatus();
  assert.equal(status.evidenceSearch.attempts, 1);
  assert.equal(h.stored.get(IDENTITY_WORK_KEY).used, IDENTITY_WORK_PER_RUN);
});

test("unfinished population totals remain unknown while observed unresolved cases are retained", async () => {
  const h = await createHarness();
  await seedOutsideAssociations(h);
  seedComplete(h);
  let status;
  for (let count = 0; count < 20; count++) {
    await h.store.identities.backfillWhenDue(h.store.docs);
    status = await h.store.identities.readStatus();
    if (status.evidence.observedUnresolved > 0) break;
    h.clock.at += IDENTITY_WORK_INTERVAL_MS;
  }
  assert.equal(status.evidence.populationComplete, false);
  assert.equal(status.evidence.unresolved, null);
  assert.ok(status.evidence.observedUnresolved > 0);
  assert.equal(status.evidence.scopeVerified, false);
  assertPrivate(status.evidence);
});

test("quarantined typed associations cannot be reported as coherent semantic coverage", async () => {
  const h = await createHarness();
  h.stored.set("identity:problem:identity:vendor:mlb:mlb:game:" + h.id, "disputed");
  const before = structuredClone([...h.stored]);
  const body = await h.read();
  assert.equal(body.unresolved, 1);
  assert.equal(body.coherent, 0);
  assert.equal(body.scopeVerified, false);
  assert.equal(body.groups[0].reason, "association_problem");
  assert.deepEqual([...h.stored], before);
});

test("invalid capture times withdraw proof even when catalog data is unchanged", async () => {
  for (const capturedAt of [-1, BASE_TIME + 86400000, "private-time"]) {
    const h = await createHarness();
    seedComplete(h);
    await finishEvidence(h);
    const record = structuredClone(h.stored.get(h.catalogKey));
    record.answer.at = capturedAt;
    await assertInvalidates(h, () => h.store.identities.writeEvidenceSource(h.catalogKey, record));
  }
});

test("an incorrect retained explicit date remains unresolved rather than clearing scope", async () => {
  const h = await createHarness({ date: "2025-06-01" });
  const body = await h.read();
  assert.equal(body.unresolved, 1);
  assert.equal(body.coherent, 0);
  assert.equal(body.scopeVerified, false);
  assert.equal(body.groups[0].reason, "mutable_fact_freshness_unverified");
});

test("a coherent first association cannot stop coverage of later unresolved mappings", async () => {
  const h = await createHarness();
  await seedOutsideAssociations(h);
  const later = h.stored.get(nameRotationKey(2024, "ATL"));
  h.stored.delete(nameRotationKey(2024, "ATL"));
  h.stored.set(nameRotationKey(2026, "ATL"), later);
  const body = await h.read();
  assert.equal(body.populationComplete, true);
  assert.equal(body.examined, 3);
  assert.equal(body.coherent, 1);
  assert.equal(body.unresolved, 2);
  assert.equal(body.scopeVerified, false);
});

test("large unmatched starter tails remain bounded and cannot hide a typed association", async () => {
  const h = await createHarness();
  h.stored
    .get(nameRotationKey(2025, "PHI"))
    .games.push(...Array.from({ length: 40 }, (_, index) => ({ id: index + 1 })));
  const body = await h.read();
  assert.equal(body.populationTotal, 41);
  assert.equal(body.visited, 41);
  assert.equal(body.absentAssociations, 40);
  assert.equal(body.selected, 1);
  assert.equal(body.coherent, 1);
  assert.equal(body.scopeVerified, true);
});

test("obsolete evidence versions restart verification without replaying structural coverage", async () => {
  const h = await createHarness();
  seedComplete(h);
  await finishEvidence(h);
  h.stored.get(IDENTITY_BACKFILL_KEY).evidenceVersion = EVIDENCE_VERSION - 1;
  let status = await h.store.identities.readStatus();
  assert.equal(status.evidence.scopeVerified, false);
  assert.equal(status.evidenceSearch.attempts, 0);
  h.clock.at += IDENTITY_WORK_INTERVAL_MS;
  await h.store.identities.backfillWhenDue(h.store.docs);
  status = await h.store.identities.readStatus();
  assert.equal(status.evidenceSearch.attempts, 1);
  assert.equal(status.backfill.checkedDocuments, 999);
});

test("health does not admit population work before the first eligible alarm step", async () => {
  const h = await createHarness();
  seedComplete(h);
  h.store.startUpdating = async () => {};
  const before = structuredClone([...h.stored]);
  const env = {
    APP_KEY: "k3y",
    STORE: {
      idFromName: () => "store",
      get: () => ({ fetch: (request) => h.store.fetch(new Request(request)) }),
    },
  };
  const body = await (await worker.fetch(new Request("https://example.test/health"), env)).json();
  assert.equal(body.identity.evidenceSearch.attempts, 0);
  assert.equal(body.identity.evidence.populationComplete, false);
  assert.equal(body.identity.evidence.scopeVerified, false);
  assert.deepEqual([...h.stored], before);
});

test("unmatched game observations without an alias remain unresolved and invalidate scope", async () => {
  const h = await createHarness();
  h.stored.get(nameRotationKey(2025, "PHI")).games.push({ id: 1 });
  seedComplete(h);
  await finishEvidence(h);
  const generation = h.stored.get(IDENTITY_EVIDENCE_REVISION_KEY);
  await h.store.identities.lookup.save([
    { type: "game", vendor: "mlb", vendorId: "1", evidence: { method: "discovery" } },
  ]);
  assert.notEqual(h.stored.get(IDENTITY_EVIDENCE_REVISION_KEY), generation);
  assert.equal((await h.store.identities.readStatus()).evidence.scopeVerified, false);
  h.clock.at += IDENTITY_WORK_INTERVAL_MS;
  const status = await finishEvidence(h);
  assert.equal(status.evidence.selected, 2);
  assert.equal(status.evidence.unresolved, 1);
  assert.equal(status.evidence.coherent, 1);
  assert.equal(status.evidence.scopeVerified, false);
});

test("a same-size changed source inventory fails closed even without a revision update", async () => {
  const h = await createHarness();
  let step = await h.readStep();
  const rotation = structuredClone(h.stored.get(nameRotationKey(2025, "PHI")));
  rotation.club = "ATL";
  h.stored.delete(nameRotationKey(2025, "PHI"));
  h.stored.set(nameRotationKey(2025, "ATL"), rotation);
  for (let count = 0; count < 20 && !step.done; count++) step = await h.readStep(step.cursor);
  assert.equal(step.receipt.reason, "evidence_inputs_changed");
  assert.equal(step.receipt.populationComplete, false);
  assertPrivate(step.receipt);
});

test("actual rotation content binds a resumed document even when markers are unchanged", async () => {
  const h = await createHarness();
  const rotation = h.stored.get(nameRotationKey(2025, "PHI"));
  rotation.games.push(...Array.from({ length: 8 }, (_, index) => ({ id: index + 1 })));
  let step = await readToStage(h, "associations");
  step = await h.readStep(step.cursor);
  assert.ok(step.cursor.source);
  rotation.games[0].date = "2025-06-01";
  step = await h.readStep(step.cursor);
  assert.equal(step.done, true);
  assert.equal(step.receipt.reason, "evidence_inputs_changed");
});

test("association tokens bind a pending comparison without changing its target", async () => {
  const h = await createHarness();
  let step = await readToStage(h, "catalogs");
  h.stored.get("identity:vendor:mlb:mlb:game:" + h.id).associationToken = crypto.randomUUID();
  step = await h.readStep(step.cursor);
  assert.equal(step.done, true);
  assert.equal(step.receipt.reason, "evidence_inputs_changed");
});

test("populated retained facts bind independent catalog continuation", async () => {
  const h = await createHarness();
  h.stored.set(nameRotationKey(2023, "ATL"), { club: "ATL", games: [{ id: 1 }] });
  let step = await h.readStep();
  for (let count = 0; count < 20; count++) {
    step = await h.readStep(step.cursor);
    if (
      step.cursor?.pending?.yearOffset > 0 &&
      step.cursor.pending.yearOffset < step.cursor.years.length
    )
      break;
  }
  assert.ok(step.cursor.pending.factsDigest);
  h.stored.get("identity:entity:mlb:game:" + h.id).facts.date = "2025-06-01";
  step = await h.readStep(step.cursor);
  assert.equal(step.done, true);
  assert.equal(step.receipt.reason, "evidence_inputs_changed");
});

test("no incomplete step may report complete population or a verified scope", async () => {
  const h = await createHarness();
  let cursor = "";
  for (let count = 0; count < 30; count++) {
    const step = await h.readStep(cursor);
    if (step.done) {
      assert.equal(step.receipt.scopeVerified, true);
      return;
    }
    assert.equal(step.receipt.populationComplete, false);
    assert.equal(step.receipt.scopeVerified, false);
    cursor = step.cursor;
  }
  assert.fail("The fixture must finish");
});

test("a definite season inconsistency blocks verification without other uncertainty", async () => {
  const h = await createHarness({ season: 2025 });
  const body = await h.read();
  assert.equal(body.inconsistent, 1);
  assert.equal(body.unresolved, 0);
  assert.equal(body.scopeVerified, false);
});

test("a club with no finished game yet holds no numbers and leaves the population whole", async () => {
  const schedule = structuredClone(rotationFixture);
  for (const row of schedule.dates[0].games)
    row.status = { abstractGameState: "Preview", codedGameState: "S", detailedState: "Scheduled" };
  const openingDay = describeClubStarts({
    club: "ATL",
    from: "2026-03-12",
    through: "2026-03-26",
    schedule,
    pitchers: new Map(),
  });
  assert.deepEqual(openingDay.games, []);

  const h = await createHarness();
  h.stored.set(nameRotationKey(2026, "ATL"), openingDay);
  const body = await h.read();
  assert.equal(body.rotationDocuments, 2);
  assert.equal(body.populationTotal, 1);
  assert.equal(body.invalidRotations, 0);
  assert.equal(body.scopeVerified, true);

  h.stored.delete(nameRotationKey(2025, "PHI"));
  const empty = await h.read();
  assert.equal(empty.populationTotal, 0);
  assert.equal(empty.populationComplete, true);
  assert.equal(empty.scopeVerified, false);
  assert.equal(empty.reason, "no_retained_starter_numbers");
});

test("a failed revision leaves every source document and its origins as they were", async () => {
  const rotationKey = nameRotationKey(2025, "PHI");
  const changes = {
    rotation: (h) =>
      h.store.docs.write(rotationKey, { ...h.stored.get(rotationKey), through: "2026-01-01" }),
    marker: (h) => h.store.docs.write(marker, { ...h.stored.get(marker), isWhole: false }),
    current: (h) => h.store.docs.write(CURRENT_SEASON_PATH, { season: 2027 }),
    removed: (h) => h.store.docs.remove(rotationKey),
  };
  for (const [kind, change] of Object.entries(changes)) {
    const h = await createHarness();
    h.stored.set(nameProvenanceKey(rotationKey), { parts: { games: { source: "mlb" } } });
    const readSources = () =>
      [rotationKey, nameProvenanceKey(rotationKey), marker, CURRENT_SEASON_PATH].map((key) =>
        structuredClone(h.stored.get(key)),
      );
    const before = readSources();
    const transact = h.ctx.storage.transaction;
    h.ctx.storage.transaction = (callback) =>
      transact((transaction) =>
        callback({
          ...transaction,
          put: async (key, value) => {
            if (key === IDENTITY_EVIDENCE_REVISION_KEY) throw new Error("Metadata write failed");
            return transaction.put(key, value);
          },
        }),
      );
    await assert.rejects(() => change(h), /Metadata write failed/, kind);
    assert.deepEqual(readSources(), before, kind);
  }
});

test("removing a rotation removes its origins too", async () => {
  const h = await createHarness();
  const key = nameRotationKey(2025, "PHI");
  h.stored.set(nameProvenanceKey(key), { parts: { games: { source: "mlb" } } });
  await h.store.docs.remove(key);
  assert.equal(h.stored.has(key), false);
  assert.equal(h.stored.has(nameProvenanceKey(key)), false);
});

/** A store of one release over the harness's storage, with the feed storage it hands its league. */
function createReleaseStore(context, release, clock) {
  let feeds;
  const Store = createSeasonStore({
    ...LEAGUE,
    release,
    identity: identityPolicy,
    createLoadSnapshot: (storage) => {
      feeds = storage;
      return async () => assert.fail("No snapshot reads");
    },
  });
  const store = new Store(context.ctx, {}, { now: () => clock.at });
  store.updateSeason = async () => IDENTITY_WORK_INTERVAL_MS;
  return { store, feeds };
}

test("forgetting a kept catalog through the store's feed storage withdraws its evidence", async () => {
  const h = await createHarness();
  const { feeds } = createReleaseStore(h, "commit-1", h.clock);
  const feedKey = h.catalogKey.slice(nameStoredFeedKey("").length);
  await assertInvalidates(h, () => feeds.delete(feedKey));
  assert.equal(h.stored.has(h.catalogKey), false);
});

test("facts updated in a caller's transaction withdraw evidence with them", async () => {
  const h = await createHarness();
  const identities = createIdentityDocuments(
    h.ctx.storage,
    { ...identityPolicy, nativeIdMode: "internal" },
    () => h.clock.at,
  );
  await assertInvalidates(h, () =>
    h.ctx.storage.transaction((transaction) =>
      identities.lookup.updateRegisteredFacts(
        [{ type: "game", vendor: "mlb", internalId: h.id, facts: { date: "2025-06-01" } }],
        null,
        transaction,
      ),
    ),
  );
});

async function createReleaseHistory() {
  const h = await createHarness();
  const update = async (release) => {
    const { store } = createReleaseStore(h, release, h.clock);
    await store.alarm();
    return (await store.identities.readStatus()).evidence.scopeVerified === true;
  };
  // An earlier release saves its name with its updates and changes a source without marking it.
  const updateUntracked = () => {
    const key = nameRotationKey(2025, "PHI");
    const rotation = structuredClone(h.stored.get(key));
    rotation.games.push({ date: "2025-09-01", id: rotation.games.length });
    h.stored.set(key, rotation);
    h.stored.set(SCHEDULE_KEY, { ...h.stored.get(SCHEDULE_KEY), release: "untracked" });
  };
  const verify = async () => {
    seedComplete(h);
    h.clock.at += IDENTITY_WORK_INTERVAL_MS;
    return finishEvidence(h);
  };
  return { h, update, updateUntracked, verify };
}

test("releases that mark revisions pass evidence on, even past an interrupted first update", async () => {
  const { h, update, verify } = await createReleaseHistory();
  await update("tracked-1");
  await verify();
  assert.equal(await update("tracked-1"), true);
  await createReleaseStore(h, "tracked-2", h.clock).store.noteEvidenceWriter();
  assert.equal(await update("tracked-2"), true);
  assert.equal(await update("tracked-1"), true);
});

test("a release that marked no revisions leaves no evidence current when any release returns", async () => {
  for (const returning of ["tracked-1", "tracked-2"]) {
    const { h, update, updateUntracked, verify } = await createReleaseHistory();
    updateUntracked();
    await update("tracked-1");
    const { populationTotal } = (await verify()).evidence;
    updateUntracked();
    assert.equal(await update(returning), false, returning);
    assert.equal(h.stored.get(IDENTITY_EVIDENCE_WRITER_KEY).release, returning);
    assert.equal((await verify()).evidence.populationTotal, populationTotal + 1);
    assert.equal(await update("tracked-3"), true, "the release after it");
  }
});

const createStarterGames = (year, count) =>
  Array.from({ length: count / 2 }, (_, index) =>
    createSeasonGame(year, [500001 + index * 2, 500002 + index * 2], index),
  );

const saveStarterAsGame = (h, id) =>
  h.store.identities.lookup.save([
    {
      type: "game",
      vendor: "mlb",
      vendorId: String(id),
      internalId: String(id),
      facts: { season: 2025 },
      evidence: { method: "existing-id" },
    },
  ]);

test("starters a club's rotation no longer keeps are checked from the season's catalog", async () => {
  const h = await createHarness();
  await seedCatalog(h.stored, 2025, createStarterGames(2025, 10));
  const clean = await h.read();
  assert.equal(clean.populationTotal, 11);
  assert.equal(clean.visited, 11);
  assert.equal(clean.absentAssociations, 10);
  assert.equal(clean.coherent, 1);
  assert.equal(clean.scopeVerified, true);
  assert.deepEqual(clean.source.starterYears, [2025]);
  assert.deepEqual(clean.source.unavailableStarterYears, []);

  await saveStarterAsGame(h, 500007);
  const before = structuredClone([...h.stored]);
  const wrong = await h.read();
  assert.equal(wrong.populationTotal, 11);
  assert.equal(wrong.selected, 2);
  assert.equal(wrong.coherent, 1);
  assert.equal(wrong.unresolved, 1);
  assert.equal(wrong.populationComplete, true);
  assert.equal(wrong.scopeVerified, false);
  assert.equal(wrong.reason, "unresolved_associations");
  assert.ok(!JSON.stringify(wrong).includes("500007"));
  assertPrivate(wrong);
  assert.deepEqual([...h.stored], before);
});

test("every rotation season's starters are checked, whichever season comes last", async () => {
  const h = await createHarness();
  for (const year of [2023, 2024])
    h.stored.set(nameRotationKey(year, "ATL"), { club: "ATL", games: [] });
  for (const year of [2023, 2024, 2025])
    await seedCatalog(h.stored, year, createStarterGames(year, 6));
  await saveStarterAsGame(h, 500006);
  const body = await h.read();
  assert.deepEqual(body.source.starterYears, [2023, 2024, 2025]);
  assert.equal(body.populationTotal, 19);
  assert.equal(body.visited, 19);
  assert.equal(body.unresolved, 3);
  assert.equal(body.populationComplete, true);
});

test("a rotation season without its catalog's starters leaves the population unknown", async () => {
  const catalogKey = await nameCatalogKey(2025);
  const changes = {
    missing: (h) => h.stored.delete(catalogKey),
    unmarked: (h) => h.stored.delete("schedule-revisions/2025"),
    malformed: (h) => seedCatalog(h.stored, 2025, [createSeasonGame(2025, ["private-starter"])]),
  };
  for (const [name, change] of Object.entries(changes)) {
    const h = await createHarness();
    await change(h);
    const body = await h.read();
    assert.equal(body.reason, "starter_catalog_unavailable", name);
    assert.deepEqual(body.source.unavailableStarterYears, [2025], name);
    assert.equal(body.populationTotal, null, name);
    assert.equal(body.unexamined, null, name);
    assert.equal(body.populationComplete, false, name);
    assert.equal(body.scopeVerified, false, name);
    assert.equal(body.examined, 1, name);
    assertPrivate(body);
  }
});

test("starters that change during the pass restart it", async () => {
  const seedStarters = (h, count) => seedCatalog(h.stored, 2025, createStarterGames(2025, count));
  const readToStarters = (h) => readUntil(h, (cursor) => cursor.source?.year === 2025);
  for (const readToChange of [(h) => readToStage(h, "associations"), readToStarters]) {
    const h = await createHarness();
    await seedStarters(h, 10);
    let step = await readToChange(h);
    await seedStarters(h, 8);
    while (!step.done) step = await h.readStep(step.cursor);
    assert.equal(step.receipt.reason, "evidence_inputs_changed");
  }
});

test("a season's starters are listed once each, and never when malformed or too many", () => {
  const readPairs = (...pairs) =>
    readCatalogStarters({ games: pairs.map((pair) => nameStarters(game, pair)) });
  assert.deepEqual(readPairs([500002, 500001], [500001, 500002]).ids, ["500001", "500002"]);
  for (const id of ["500001", -1, 1.5, {}]) assert.equal(readPairs([500002, id]), null);
  for (const starter of [{}, { id: null }, { fullName: "Example" }, "bad", 7, []]) {
    const row = nameStarters(game, [500002]);
    row.teams.home.probablePitcher = starter;
    assert.equal(readCatalogStarters({ games: [row] }), null);
  }
  const seasonOf = (count) => Array.from({ length: count }, (_, index) => [index + 1]);
  assert.equal(readPairs(...seasonOf(MAX_SEASON_STARTERS)).ids.length, MAX_SEASON_STARTERS);
  assert.equal(readPairs(...seasonOf(MAX_SEASON_STARTERS + 1)), null);
});

test("finished games that name no starter are counted, and unplayed ones aren't", async () => {
  const unplayed = {
    ...createSeasonGame(2025, [], 1),
    status: { abstractGameState: "Preview", codedGameState: "S", detailedState: "Scheduled" },
  };
  const h = await createHarness();
  await seedCatalog(h.stored, 2025, [
    createSeasonGame(2025, [500001]),
    createSeasonGame(2025, [], 2),
    unplayed,
  ]);
  const body = await h.read();
  assert.equal(body.populationTotal, 2);
  assert.equal(body.unnamedStarts, 3);
  const uncounted = await readToStage(h, "starters");
  assert.equal(uncounted.receipt.unnamedStarts, null);
});

test("the population stays unknown until its starters are counted", async () => {
  const h = await createHarness();
  await seedCatalog(h.stored, 2025, createStarterGames(2025, 10));
  const uncounted = await readToStage(h, "starters");
  assert.equal(uncounted.receipt.populationTotal, null);
  assert.equal(uncounted.receipt.unexamined, null);
  const counted = await readToStage(h, "associations");
  assert.equal(counted.receipt.populationTotal, 11);
  assert.equal(counted.receipt.unexamined, 11);
});

test("saved starter progress resumes only when its seasons and counts hold together", async () => {
  const h = await createHarness();
  const { cursor } = await readToStage(h, "associations");
  const resumeWith = async (changes) =>
    (await h.readStep({ ...structuredClone(cursor), ...changes })).receipt.reason;
  const digest = "0".repeat(64);
  for (const changes of [
    { starterYears: [2025, 2025] },
    { starterYears: [2024, 2025] },
    { pendingStarterYears: [2025, 2025] },
    { pendingStarterYears: undefined },
    { unavailableStarterYears: [2025, 2025] },
    { source: { key: null, year: 2026, offset: 0, digest } },
  ])
    assert.equal(await resumeWith(changes), "evidence_checkpoint_unavailable");
  const numbers = MAX_EVIDENCE_ROTATIONS * MAX_ROTATION_ROWS + 1;
  assert.equal(await resumeWith({ counts: { ...cursor.counts, numbers } }), "verification_pending");
});
