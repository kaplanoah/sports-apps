import test from "node:test";
import assert from "node:assert/strict";
import { MIGRATION_KEY_LIMIT, keep, migrateStoreIds } from "../shared/worker/identity-migration.js";
import { STORE_RECORD_RENAMES } from "../shared/worker/store-record-renames.js";
import {
  IDENTITY_EVIDENCE_REVISION_KEY,
  IDENTITY_EVIDENCE_WRITER_KEY,
  IDENTITY_MIGRATION_KEY,
  nameIdentityEntityPrefix,
  nameIdentityModeKey,
  renameIdentityRecord,
} from "../shared/worker/identity.js";
import { nameProvenanceKey } from "../shared/worker/part-provenance.js";
import { REMINDER_FACTS_KEY } from "../shared/worker/game-reminders.js";
import { isMintedId } from "../shared/page/store-path.js";
import { createDurableObjectContext } from "./durable-object-context.js";

const LEAGUE = "wnba";
const NOW = Date.parse("2026-12-17T15:00:00Z");
const HOUR_MS = 60 * 60 * 1000;
const GAME = "1022600001";
const OTHER_GAME = "1022600002";
const UNKNOWN_GAME = "1022699999";
const PLAYER = "1642286";
const READ_AT = "2026-06-01T20:00:00.000Z";
const RELEASE = "abc1234";

const nameEntityKey = (type, id) => `${nameIdentityEntityPrefix(LEAGUE, type)}${id}`;
const nameVendorKey = (type, vendorId) => `identity:vendor:${LEAGUE}:${LEAGUE}:${type}:${vendorId}`;
const MODE_KEY = nameIdentityModeKey(LEAGUE);

// A league's own document naming a game in its key and its body, as each league's rules rename.
const GAME_DOCUMENTS = {
  matches: (key) => key.startsWith("games/"),
  rename: (key, game, ids) => {
    const id = ids.game(game.id);
    return { key: `games/${id}`, value: { ...game, id } };
  },
};

// Records every store keeps whatever its league, with what each becomes under minted IDs.
const KEPT_RECORDS = {
  "job:details:finals-kept:2026": [GAME],
  "job:players:count:box-score": 3,
  "job:highlights:feeds": { scoreboard: { since: READ_AT } },
  [`job:news:${"7".repeat(32)}`]: { checkedAt: READ_AT },
  "job:highlights:highlights-filled:2026": 2,
  "job:players:past-retry:2025": READ_AT,
  "job:news:rules": 4,
  "job:news:story:a1": { title: "A story" },
  "job:news:usage:2026-12": 5,
  "job:news:photo:a1": { width: 1200 },
  "live/current": { season: 2026 },
  "live/status": { updatedAt: READ_AT },
  "live/feeds": {},
  "news/cards": [],
  "push:signing-key": { kty: "EC" },
  "poll:schedule": 60_000,
  "players/status": { ok: true },
  "job-due:details": NOW,
  "job-running:details": NOW,
  "feed:scoreboard": { body: GAME },
  [IDENTITY_EVIDENCE_REVISION_KEY]: "revision",
  [IDENTITY_EVIDENCE_WRITER_KEY]: { release: "abc1234", follows: null },
};

function seedRecord(stored, type, id, vendorId = id) {
  stored.set(nameEntityKey(type, id), {
    id,
    league: LEAGUE,
    type,
    vendors: { [LEAGUE]: vendorId },
  });
  stored.set(nameVendorKey(type, vendorId), {
    internalId: id,
    type,
    league: LEAGUE,
    vendor: LEAGUE,
    vendorId,
  });
}

function seedStore(records = {}) {
  const context = createDurableObjectContext();
  seedRecord(context.stored, "game", GAME);
  seedRecord(context.stored, "player", PLAYER);
  for (const [key, value] of Object.entries(records)) context.stored.set(key, value);
  return context;
}

function moveStore(context, target, options = {}) {
  return migrateStoreIds(context.ctx.storage, {
    league: LEAGUE,
    vendor: LEAGUE,
    formerVendors: [],
    target,
    rules: [GAME_DOCUMENTS, ...STORE_RECORD_RENAMES],
    release: RELEASE,
    isCovered: async () => true,
    now: () => NOW,
    ...options,
  });
}

const readMintedId = (stored, type, vendorId) =>
  stored.get(nameVendorKey(type, vendorId)).internalId;

const readMarker = (context) => context.stored.get(IDENTITY_MIGRATION_KEY);

/** Every record but how the last move went, which each move rewrites. */
const listRecords = (stored) =>
  new Map([...stored].filter(([key]) => key !== IDENTITY_MIGRATION_KEY));

const seedShared = () =>
  seedStore({
    ...KEPT_RECORDS,
    [`games/${GAME}`]: { id: GAME, state: "final" },
    "job:details:final-reads:2026": { [GAME]: READ_AT, [UNKNOWN_GAME]: READ_AT },
    "job:highlights:highlight-reads:2026": { [GAME]: READ_AT },
    "job:highlights:history-highlight-reads:2025": { [UNKNOWN_GAME]: READ_AT },
    "job:details:detail-answer:preview:1": { answer: {} },
    "push:subscription:a1": { reminderReceipts: { [GAME]: READ_AT, [UNKNOWN_GAME]: READ_AT } },
    "push:retired:a2": { reminderReceipts: { [GAME]: READ_AT } },
    "push:subscription:a3": { endpoint: "https://push.example/a3" },
    "players-history/status": { ok: true },
    [REMINDER_FACTS_KEY]: {
      games: [{ id: GAME, identityGuards: [{ internalId: GAME, type: "game", token: "t" }] }],
    },
  });

test("a move to minted IDs renames every record that names a game and keeps the rest", async () => {
  const context = seedShared();
  const { stored } = context;

  const marker = await moveStore(context, "internal");

  const game = readMintedId(stored, "game", GAME);
  const player = readMintedId(stored, "player", PLAYER);
  assert.ok(isMintedId("game", game));
  assert.ok(isMintedId("player", player));
  assert.equal(marker.migratedAt, new Date(NOW).toISOString());
  assert.deepEqual(stored.get(IDENTITY_MIGRATION_KEY), marker);
  assert.equal(stored.get(MODE_KEY), "internal");
  assert.equal(stored.get(nameEntityKey("game", GAME)), undefined);
  assert.deepEqual(stored.get(nameEntityKey("game", game)).vendors, { [LEAGUE]: GAME });
  assert.equal(stored.get(nameEntityKey("player", player)).id, player);
  assert.equal(stored.get(`games/${GAME}`), undefined);
  assert.deepEqual(stored.get(`games/${game}`), { id: game, state: "final" });
  assert.deepEqual(stored.get("job:details:final-reads:2026"), { [game]: READ_AT });
  assert.deepEqual(stored.get("job:highlights:highlight-reads:2026"), { [game]: READ_AT });
  assert.deepEqual(stored.get("job:highlights:history-highlight-reads:2025"), {});
  assert.equal(stored.has("job:details:detail-answer:preview:1"), false);
  assert.deepEqual(stored.get("push:subscription:a1"), { reminderReceipts: { [game]: READ_AT } });
  assert.deepEqual(stored.get("push:retired:a2"), { reminderReceipts: { [game]: READ_AT } });
  assert.deepEqual(stored.get("push:subscription:a3"), { endpoint: "https://push.example/a3" });
  assert.deepEqual(stored.get(REMINDER_FACTS_KEY), {
    games: [{ id: game, identityGuards: [{ internalId: game, type: "game", token: "t" }] }],
  });
  assert.deepEqual(stored.get("players-history/status"), { ok: true });
  for (const [key, value] of Object.entries(KEPT_RECORDS))
    assert.deepEqual(stored.get(key), value, key);
});

test("a move back to the league's IDs gives every record the ID it had", async () => {
  const context = seedShared();
  await moveStore(context, "internal");

  const marker = await moveStore(context, "vendor");

  assert.ok(marker.migratedAt);
  const after = listRecords(context.stored);
  assert.equal(after.get(MODE_KEY), "vendor");
  after.delete(MODE_KEY);
  const expected = listRecords(seedShared().stored);
  expected.set("job:details:final-reads:2026", { [GAME]: READ_AT });
  expected.set("job:highlights:history-highlight-reads:2025", {});
  expected.delete("job:details:detail-answer:preview:1");
  expected.set("push:subscription:a1", { reminderReceipts: { [GAME]: READ_AT } });
  assert.deepEqual(after, expected);
});

test("a league that changed its source moves from its old source's IDs and back by the first source naming each record", async () => {
  const espnGame = "401700001";
  const context = seedStore({ [`games/${GAME}`]: { id: GAME, state: "final" } });
  const { stored } = context;
  stored.get(nameEntityKey("game", GAME)).vendors.espn = espnGame;
  stored.set(`identity:vendor:espn:${LEAGUE}:game:${espnGame}`, {
    internalId: GAME,
    type: "game",
    league: LEAGUE,
    vendor: "espn",
    vendorId: espnGame,
  });
  const sources = { vendor: "espn", formerVendors: [LEAGUE] };

  assert.ok((await moveStore(context, "internal", sources)).migratedAt);
  const game = readMintedId(stored, "game", GAME);
  assert.ok(isMintedId("game", game));
  assert.ok(stored.has(`games/${game}`));

  assert.ok((await moveStore(context, "vendor", sources)).migratedAt);
  assert.equal(stored.get(MODE_KEY), "vendor");
  assert.deepEqual(stored.get(`games/${espnGame}`), { id: espnGame, state: "final" });
  assert.equal(stored.get(nameEntityKey("game", espnGame)).id, espnGame);
  assert.equal(stored.get(nameEntityKey("player", PLAYER)).id, PLAYER);
});

test("a restore refuses, changing nothing, when a player's ID from the current source is another's from the source the league left", async () => {
  const context = createDurableObjectContext();
  const { stored } = context;
  stored.set(MODE_KEY, "internal");
  seedRecord(stored, "player", "p_0123456789ab", PLAYER);
  seedRecord(stored, "player", "p_ba9876543210", "1642999");
  stored.get(nameEntityKey("player", "p_ba9876543210")).vendors.espn = PLAYER;

  await assertRefused(
    context,
    { refusal: "duplicate-record", kinds: ENTITY_KINDS },
    { target: "vendor", vendor: "espn", formerVendors: [LEAGUE] },
  );
});

// A count or retry evidence the ledger keeps for a stored document, by the document's key.
const nameDocumentRecords = (documentKey) => {
  const encoded = encodeURIComponent(documentKey);
  return {
    [`identity:error:failed:${encoded}`]: 1,
    [`identity:error:rejected:${encoded}`]: 2,
    [`identity:unregistered:${encoded}`]: 3,
  };
};

test("the ledger's counts follow their document's key, or go with it", async () => {
  const detailAnswer = "job:details:detail-answer:preview:1";
  const context = seedStore({
    [`games/${GAME}`]: { id: GAME },
    ...nameDocumentRecords(`games/${GAME}`),
    [detailAnswer]: { answer: {} },
    ...nameDocumentRecords(detailAnswer),
    "identity:backfill": { offset: 7 },
  });
  const { stored } = context;

  await moveStore(context, "internal");

  const game = readMintedId(stored, "game", GAME);
  const identityKeys = [...stored.keys()].filter((key) =>
    /^identity:(error|unregistered|backfill)/.test(key),
  );
  assert.deepEqual(identityKeys.sort(), Object.keys(nameDocumentRecords(`games/${game}`)).sort());
  for (const [key, value] of Object.entries(nameDocumentRecords(`games/${game}`)))
    assert.deepEqual(stored.get(key), value, key);
});

test("a move back to the league's IDs takes the ledger's counts back too", async () => {
  const context = seedStore({
    [`games/${GAME}`]: { id: GAME },
    ...nameDocumentRecords(`games/${GAME}`),
  });
  const records = listRecords(context.stored);
  await moveStore(context, "internal");

  assert.ok((await moveStore(context, "vendor")).migratedAt);

  const after = listRecords(context.stored);
  after.delete(MODE_KEY);
  assert.deepEqual(after, records);
});

test("records only earlier releases kept go with the move, refusing nothing", async () => {
  const encoded = encodeURIComponent(`games/${GAME}`);
  const retired = [
    `identity:retry:${encoded}`,
    `identity:source-rejected:${encoded}`,
    `identity:facts-revision:${encoded}`,
  ];
  const context = seedStore({
    [`games/${GAME}`]: { id: GAME },
    ...Object.fromEntries(retired.map((key) => [key, { revision: 1 }])),
  });

  assert.ok((await moveStore(context, "internal")).migratedAt);

  for (const key of retired) assert.equal(context.stored.has(key), false, key);
  assert.ok(context.stored.has(`games/${readMintedId(context.stored, "game", GAME)}`));
});

test("a move to minted IDs waits for the ledger's coverage, moving nothing until it holds", async () => {
  const context = seedShared();
  const records = listRecords(context.stored);
  let covered = false;
  let now = NOW;
  const options = { isCovered: async () => covered, now: () => now };

  const marker = await moveStore(context, "internal", options);

  assert.deepEqual(marker, {
    target: "internal",
    release: RELEASE,
    refusal: "coverage",
    at: new Date(NOW).toISOString(),
    retryAt: new Date(NOW + HOUR_MS).toISOString(),
  });
  assert.deepEqual(listRecords(context.stored), records);
  covered = true;
  now = NOW + HOUR_MS - 1;
  assert.equal(await moveStore(context, "internal", options), null);
  now = NOW + HOUR_MS;
  assert.ok((await moveStore(context, "internal", options)).migratedAt);
});

test("a store already in the mode a move enters stays as it is", async () => {
  const context = seedStore({ [MODE_KEY]: "internal", "lineups/2026": {} });

  assert.equal(await moveStore(context, "internal"), null);
  assert.equal(context.stored.has(IDENTITY_MIGRATION_KEY), false);
  assert.equal(await moveStore(seedStore(), "vendor"), null);
});

test("a move a crash left unfinished waits a day rather than trying again at once", async () => {
  const started = {
    target: "internal",
    release: RELEASE,
    startedAt: new Date(NOW - 1000).toISOString(),
  };
  const context = seedStore({ [IDENTITY_MIGRATION_KEY]: started });
  const records = listRecords(context.stored);

  const marker = await moveStore(context, "internal");

  assert.equal(marker.refusal, "unfinished");
  assert.equal(marker.retryAt, new Date(NOW + 24 * HOUR_MS).toISOString());
  assert.deepEqual(listRecords(context.stored), records);
});

test("a refused move tries again as soon as another release runs, but not on the release it refused", async () => {
  const context = seedStore({ "lineups/2026": {} });
  const refused = await moveStore(context, "internal");
  assert.deepEqual(
    { release: refused.release, refusal: refused.refusal },
    { release: RELEASE, refusal: "unknown-record" },
  );
  const lineups = { matches: (key) => key.startsWith("lineups/"), rename: keep };
  const fixed = { rules: [lineups, GAME_DOCUMENTS, ...STORE_RECORD_RENAMES] };

  assert.equal(await moveStore(context, "internal", fixed), null);
  const moved = await moveStore(context, "internal", { ...fixed, release: "def5678" });

  assert.deepEqual(
    { release: moved.release, migratedAt: moved.migratedAt },
    { release: "def5678", migratedAt: new Date(NOW).toISOString() },
  );
});

test("a refusal saved before moves named their release waits for none", async () => {
  const context = seedStore({
    [IDENTITY_MIGRATION_KEY]: {
      target: "internal",
      refusal: "unknown-record",
      kinds: ["news/feed"],
      at: new Date(NOW - HOUR_MS).toISOString(),
      retryAt: new Date(NOW + 23 * HOUR_MS).toISOString(),
    },
  });

  assert.ok((await moveStore(context, "internal")).migratedAt);
});

test("a move a crash left unfinished on an earlier release tries again at once", async () => {
  const started = {
    target: "internal",
    release: "def5678",
    startedAt: new Date(NOW - 1000).toISOString(),
  };
  const context = seedStore({ [IDENTITY_MIGRATION_KEY]: started });

  assert.ok((await moveStore(context, "internal")).migratedAt);
});

/**
 * Each refusal leaves every record as it was, saying only what kinds of record it met.
 * @param {ReturnType<typeof createDurableObjectContext>} context
 * @param {{ refusal: string, kinds?: string[] }} expected
 * @param {{ target?: "vendor" | "internal", rules?: object[], vendor?: string, formerVendors?: string[] }} [options]
 */
async function assertRefused(context, expected, options = {}) {
  const records = listRecords(context.stored);

  const marker = await moveStore(context, options.target ?? "internal", options);

  assert.deepEqual(
    { refusal: marker.refusal, kinds: marker.kinds, retryAt: marker.retryAt },
    {
      refusal: expected.refusal,
      kinds: expected.kinds,
      retryAt: new Date(NOW + 24 * HOUR_MS).toISOString(),
    },
  );
  assert.deepEqual(readMarker(context), marker);
  assert.deepEqual(listRecords(context.stored), records);
}

test("a record no rule knows refuses the move, naming its kind without its IDs", async () => {
  await assertRefused(seedStore({ "lineups/2026-0123456789ab": {} }), {
    refusal: "unknown-record",
    kinds: ["lineups/<n>-<h>"],
  });
  await assertRefused(seedStore({ "identity:mystery:1": 1 }), {
    refusal: "unknown-record",
    kinds: ["identity:mystery"],
  });
  await assertRefused(seedStore({ [`identity:candidate:${LEAGUE}:team:x`]: GAME }), {
    refusal: "unknown-record",
    kinds: ["identity:candidate"],
  });
});

test("a ledger record no rename knows can't be renamed by itself either", () => {
  const renames = { renameId: (_type, id) => id, renameDocument: () => undefined };
  for (const key of ["identity:mystery:1", `identity:candidate:${LEAGUE}:team:x`])
    assert.throws(() => renameIdentityRecord(key, GAME, renames), /no rename knows/);
});

test("a refusal for records no rule knows names every kind it met, each once, before any other refusal", async () => {
  const context = seedStore({
    [`games/${UNKNOWN_GAME}`]: { id: UNKNOWN_GAME },
    "identity:mystery:1": 1,
    "lineups/2026-0123456789ab": {},
    "lineups/2025-ba9876543210": {},
    "news/archive": {},
  });
  seedRecord(context.stored, "game", "g_0123456789ab", OTHER_GAME);

  await assertRefused(context, {
    refusal: "unknown-record",
    kinds: ["identity:mystery", "lineups/<n>-<h>", "news/archive"],
  });
});

test("a refusal names at most twenty kinds", async () => {
  const records = Object.fromEntries(
    Array.from({ length: 25 }, (_, index) => [`unknown-${String.fromCharCode(97 + index)}`, {}]),
  );
  const context = seedStore(records);

  const marker = await moveStore(context, "internal");

  assert.equal(marker.refusal, "unknown-record");
  assert.deepEqual(marker.kinds, Object.keys(records).slice(0, 20));
});

test("documents only earlier releases kept go with the move", async () => {
  const context = seedStore({ "news/feed": { stories: [] }, "news/topics": { topics: [] } });

  assert.ok((await moveStore(context, "internal")).migratedAt);

  assert.equal(context.stored.has("news/feed"), false);
  assert.equal(context.stored.has("news/topics"), false);
});

test("a record naming a game the ledger lacks refuses the move, naming its kind", async () => {
  const vendorOnly = seedStore();
  vendorOnly.stored.set(nameVendorKey("game", OTHER_GAME), {
    internalId: OTHER_GAME,
    type: "game",
    league: LEAGUE,
    vendor: LEAGUE,
    vendorId: OTHER_GAME,
  });
  await assertRefused(vendorOnly, { refusal: "unmapped-record", kinds: ["identity:vendor"] });
  await assertRefused(seedStore({ [`games/${UNKNOWN_GAME}`]: { id: UNKNOWN_GAME } }), {
    refusal: "unmapped-record",
    kinds: ["games/<h>"],
  });
  await assertRefused(seedStore({ [REMINDER_FACTS_KEY]: { games: [{ id: UNKNOWN_GAME }] } }), {
    refusal: "unmapped-record",
    kinds: ["push:reminder-games"],
  });
});

const ENTITY_KINDS = ["identity:entity"];

test("a ledger whose entities don't each hold one league ID refuses the move, naming the ledger's entities", async () => {
  const minted = seedStore();
  seedRecord(minted.stored, "game", "g_0123456789ab", OTHER_GAME);
  await assertRefused(minted, { refusal: "unmapped-record", kinds: ENTITY_KINDS });

  const unnamed = createDurableObjectContext();
  unnamed.stored.set(MODE_KEY, "internal");
  unnamed.stored.set(nameEntityKey("game", "g_0123456789ab"), {
    id: "g_0123456789ab",
    league: LEAGUE,
    type: "game",
    vendors: {},
  });
  await assertRefused(
    unnamed,
    { refusal: "unmapped-record", kinds: ENTITY_KINDS },
    { target: "vendor" },
  );

  const shared = createDurableObjectContext();
  shared.stored.set(MODE_KEY, "internal");
  seedRecord(shared.stored, "game", "g_0123456789ab", GAME);
  seedRecord(shared.stored, "game", "g_ba9876543210", GAME);
  await assertRefused(
    shared,
    { refusal: "duplicate-record", kinds: ENTITY_KINDS },
    { target: "vendor" },
  );

  const named = seedStore({ [MODE_KEY]: "internal" });
  await assertRefused(
    named,
    { refusal: "unmapped-record", kinds: ENTITY_KINDS },
    { target: "vendor" },
  );
});

test("two records the move would keep under one key refuse it, naming the second", async () => {
  const context = seedStore({ "games/a": { id: GAME }, "games/b": { id: GAME } });

  await assertRefused(context, { refusal: "duplicate-record", kinds: ["games/b"] });
});

test("a document's provenance moves with it, and one a rule can't follow refuses the move", async () => {
  const provenance = { parts: {} };
  const kept = seedStore({
    "live/current": { season: 2026 },
    [nameProvenanceKey("live/current")]: provenance,
    "job:details:detail-answer:preview:1": {},
    [nameProvenanceKey("job:details:detail-answer:preview:1")]: provenance,
  });
  await moveStore(kept, "internal");
  assert.deepEqual(kept.stored.get(nameProvenanceKey("live/current")), provenance);
  assert.equal(kept.stored.has(nameProvenanceKey("job:details:detail-answer:preview:1")), false);

  await assertRefused(
    seedStore({
      [`games/${GAME}`]: { id: GAME },
      [nameProvenanceKey(`games/${GAME}`)]: provenance,
    }),
    { refusal: "unknown-document", kinds: ["games/<h>"] },
  );
  const inPlace = {
    matches: (key) => key === "seasons/2026",
    rename: (key, season, ids) => ({
      key,
      value: { ...season, games: season.games.map(ids.game) },
    }),
  };
  await assertRefused(
    seedStore({
      "seasons/2026": { games: [GAME] },
      [nameProvenanceKey("seasons/2026")]: provenance,
    }),
    { refusal: "unknown-document", kinds: ["seasons/<n>"] },
    { rules: [inPlace] },
  );
});

test("a move writes more records than one storage call takes, a batch at a time", async () => {
  const count = 300;
  const records = Object.fromEntries(
    Array.from({ length: count }, (_, index) => [`kept/${index}`, index]),
  );
  const moved = {
    matches: (key) => key.startsWith("kept/"),
    rename: (key, value) => ({ key: key.replace("kept/", "moved/"), value }),
  };
  const context = seedStore(records);

  assert.ok((await moveStore(context, "internal", { rules: [moved] })).migratedAt);

  for (let index = 0; index < count; index += 1) {
    assert.equal(context.stored.has(`kept/${index}`), false);
    assert.equal(context.stored.get(`moved/${index}`), index);
  }
});

test("a store too large to move in one transaction refuses the move", async () => {
  const records = Object.fromEntries(
    Array.from({ length: MIGRATION_KEY_LIMIT }, (_, index) => [`kept/${index}`, index]),
  );
  const options = { rules: [{ matches: (key) => key.startsWith("kept/"), rename: keep }] };

  await assertRefused(seedStore(records), { refusal: "too-large" }, options);
});

/**
 * Asserts a move fails: it saves the failure, naming the record it stopped at, leaves every record
 * as it was, and throws the error, which the store logs.
 * @param {ReturnType<typeof seedStore>} context
 * @param {{ kinds: string[], error: RegExp | Function }} expected
 * @param {{ rules?: object[] }} [options]
 */
async function assertFailed(context, expected, options = {}) {
  const records = listRecords(context.stored);

  await assert.rejects(moveStore(context, "internal", options), expected.error);

  const { refusal, kinds, retryAt } = readMarker(context);
  assert.deepEqual(
    { refusal, kinds, retryAt },
    {
      refusal: "failed",
      kinds: expected.kinds,
      retryAt: new Date(NOW + 24 * HOUR_MS).toISOString(),
    },
  );
  assert.deepEqual(listRecords(context.stored), records);
}

test("a rename that fails saves the move as failed, naming its record, and throws its error", async () => {
  const failing = {
    matches: (key) => key === "live/current",
    rename: () => {
      throw new Error("a rule's bug");
    },
  };
  await assertFailed(
    seedStore({ "live/current": { season: 2026 } }),
    { kinds: ["live/current"], error: /a rule's bug/ },
    { rules: [failing] },
  );

  const untyped = seedStore();
  const { type, ...vendorRecord } = untyped.stored.get(nameVendorKey("game", GAME));
  untyped.stored.set(nameVendorKey(type, GAME), vendorRecord);
  await assertFailed(untyped, { kinds: ["identity:vendor"], error: TypeError });

  const unreadable = {
    matches: (key) => key === "seasons/2026",
    rename: (key, season, ids) => ({
      key,
      value: { ...season, games: season.games.map(ids.game) },
    }),
    parts: {
      readParts: () => {
        throw new Error("a part's bug");
      },
      renamePart: (name) => name,
    },
  };
  await assertFailed(
    seedStore({
      "seasons/2026": { games: [GAME] },
      [nameProvenanceKey("seasons/2026")]: { parts: {} },
    }),
    { kinds: ["seasons/<n>"], error: /a part's bug/ },
    { rules: [unreadable] },
  );
});

test("a failed write is saved and thrown", async () => {
  const context = seedStore();
  const records = listRecords(context.stored);
  const { storage } = context.ctx;
  const broken = {
    ...storage,
    transaction: (callback) =>
      storage.transaction((transaction) =>
        callback({
          ...transaction,
          put: async () => {
            throw new Error("storage refused");
          },
        }),
      ),
  };
  await assert.rejects(
    migrateStoreIds(broken, {
      league: LEAGUE,
      vendor: LEAGUE,
      formerVendors: [],
      target: "internal",
      rules: STORE_RECORD_RENAMES,
      release: RELEASE,
      isCovered: async () => true,
      now: () => NOW,
    }),
    /storage refused/,
  );
  assert.equal(readMarker(context).refusal, "failed");
  assert.deepEqual(listRecords(context.stored), records);
});
