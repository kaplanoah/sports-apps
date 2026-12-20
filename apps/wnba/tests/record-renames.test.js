import { readFileSync } from "node:fs";
import test from "node:test";
import assert from "node:assert/strict";
import { REQUESTS } from "../worker/src/adapters/wnba.js";
import { nameScoreboardRequest, nameSummaryRequest } from "../worker/src/adapters/lead.js";
import { nameHighlightsKey } from "../worker/src/adapters/highlights.js";
import { RETIRED_MATCHES } from "../worker/src/game-details-updater.js";
import { GAME_ENDS_KEY } from "../worker/src/game-ends.js";
import { ALL_FILLED_KEY, FILLED_PREFIX } from "../worker/src/player-updater.js";
import { identityPolicy } from "../worker/src/identity-policy.js";
import { WNBA_RECORD_RENAMES } from "../worker/src/record-renames.js";
import { nameGameDetailsKey } from "../worker/src/store-docs.js";
import { SeasonStore } from "../worker/src/store.js";
import { ESPN_BOX_SCORES } from "./espn-box-score-fixtures.js";
import { listPlayerAnswers } from "./player-fixtures.js";
import { createDurableObjectContext } from "../../../tests/durable-object-context.js";
import {
  SEASON_RECORD_PARTS,
  SEASON_SCHEDULE_PARTS,
} from "../../../shared/worker/basketball-documents.js";
import { nameJobKey } from "../../../shared/worker/background-job.js";
import { nameStoredFeedKey } from "../../../shared/worker/feed-keeper.js";
import {
  createIdentityLookup,
  createRecordIds,
  IDENTITY_MIGRATION_KEY,
  IDENTITY_PREFIX,
  nameIdentityModeKey,
} from "../../../shared/worker/identity.js";
import { migrateStoreIds } from "../../../shared/worker/identity-migration.js";
import { nameProvenanceKey, readPartOrigin } from "../../../shared/worker/part-provenance.js";
import { STORE_RECORD_RENAMES } from "../../../shared/worker/store-record-renames.js";
import { isMintedId } from "../../../shared/page/store-path.js";

/** @param {string} name */
const readFixture = (name) =>
  JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8"));

const afternoon = readFixture("2026-09-30-afternoon.json");
const games = readFixture("2026-10-01-games.json");
const NOW = Date.parse(afternoon.now);
const RULES = [...WNBA_RECORD_RENAMES, ...STORE_RECORD_RENAMES];
const MINTED_ID = /\b[gp]_[0-9a-f]{12}\b/g;
const PROVENANCE_PREFIX = nameProvenanceKey("");
const GAME_DOCUMENT = "gameDocument";
const DECODED_FACT_HOLDERS = new Set([GAME_DOCUMENT, "lastGame", "nextGame"]);
const GAME_DOCUMENT_KEY = /^(?:games|highlights)\//;
const DOCUMENT_PARTS = { seasons: SEASON_RECORD_PARTS, schedules: SEASON_SCHEDULE_PARTS };

const FEEDS = {
  ...listPlayerAnswers(),
  [REQUESTS.scoreboard]: afternoon.responses.scoreboard,
  [REQUESTS.schedule]: games.preview.schedule,
  [REQUESTS.bracket(afternoon.season)]: afternoon.responses.bracket,
  [REQUESTS.standings(afternoon.season)]: afternoon.responses.standings,
  ...Object.fromEntries(
    Object.values(ESPN_BOX_SCORES.games).flatMap(({ game, eventId, scoreboard, summary }) => [
      [nameScoreboardRequest(game.start), scoreboard],
      [nameSummaryRequest(eventId), summary],
    ]),
  ),
};

/** @param {string} url */
const fetchFeed = async (url) =>
  url in FEEDS ? Response.json(FEEDS[url]) : new Response("", { status: 404 });

/**
 * A store's every document as its update and background jobs save them from the recorded feeds,
 * on the ID mode given, with the clock held still so two stores' times agree.
 * @param {"vendor" | "internal"} mode
 */
async function buildStore(mode) {
  const { ctx, stored, blocked } = createDurableObjectContext();
  stored.set(nameIdentityModeKey("wnba"), mode);
  const store = new SeasonStore(ctx, {}, { now: () => NOW, fetchImpl: fetchFeed });
  await Promise.all(blocked);
  await store.updateSeason();
  await store.startDueJobs(NOW);
  await Promise.all(store.jobRuns.values());
  return { ctx, stored };
}

/**
 * The games ESPN's recorded summaries are of, those whose details the store kept first.
 * @param {Map<string, any>} stored
 */
const listGameIdsByDetails = (stored) =>
  Object.keys(ESPN_BOX_SCORES.games).sort(
    (first, second) =>
      Number(stored.has(nameGameDetailsKey(second))) -
      Number(stored.has(nameGameDetailsKey(first))),
  );

/**
 * A store on the league's IDs moved as it starts once its backfill is done, after the retry time of
 * the refusal it met as it was built.
 * @param {any} storage
 */
async function moveToMintedIds(storage) {
  const { retryAt } = await storage.get(IDENTITY_MIGRATION_KEY);
  return migrateStoreIds(storage, {
    league: "wnba",
    vendor: identityPolicy.vendor,
    target: "internal",
    rules: RULES,
    release: null,
    isCovered: async () => true,
    now: () => Date.parse(retryAt),
  });
}

/**
 * Text with each minted ID swapped for the league's ID the ledger keeps it for, so two stores that
 * minted different IDs for one record read alike.
 * @param {Map<string, any>} stored
 */
function createIdNamer(stored) {
  const names = new Map();
  for (const [key, entity] of stored)
    if (key.startsWith(`${IDENTITY_PREFIX}entity:`))
      names.set(entity.id, `<${entity.type}:${entity.vendors[identityPolicy.vendor]}>`);
  return (/** @type {string} */ text) => text.replace(MINTED_ID, (id) => names.get(id) ?? id);
}

/**
 * A value with games that share a start in one order, since a store orders those by their IDs.
 * The Cup Final flag a store decodes from the league's ID onto a game document and its nearest
 * games is left out, since a minted ID can't give it and no reader takes it from there.
 * @param {any} value
 * @param {string} [field]
 * @returns {any}
 */
function normalizeValue(value, field = "") {
  if (Array.isArray(value)) {
    const items = value.map((item) => normalizeValue(item));
    return items.every(
      (item) => item && typeof item === "object" && "id" in item && "start" in item,
    )
      ? items.sort((first, second) =>
          first.start === second.start
            ? String(first.id).localeCompare(String(second.id))
            : String(first.start).localeCompare(String(second.start)),
        )
      : items;
  }
  if (!value || typeof value !== "object") return value;
  const entries = Object.entries(value).filter(
    ([name]) => !(name === "isCupFinal" && DECODED_FACT_HOLDERS.has(field)),
  );
  return Object.fromEntries(entries.map(([name, part]) => [name, normalizeValue(part, name)]));
}

/** @param {string} key */
const isStatusKey = (key) => key.endsWith("/status");

/**
 * The documents a store keeps, keyed and named by the league's IDs. A status's message names a
 * game by the ID it had when the run failed, until the next run writes it again.
 * @param {Map<string, any>} stored
 */
function describeDocuments(stored) {
  const nameIds = createIdNamer(stored);
  return new Map(
    [...stored]
      .filter(
        ([key]) =>
          !key.startsWith(IDENTITY_PREFIX) &&
          !key.startsWith(PROVENANCE_PREFIX) &&
          !isStatusKey(key),
      )
      .map(([key, value]) => [
        nameIds(key),
        normalizeValue(
          JSON.parse(nameIds(JSON.stringify(value))),
          GAME_DOCUMENT_KEY.test(key) ? GAME_DOCUMENT : "",
        ),
      ]),
  );
}

/**
 * The ledger's mappings, records and candidate groups, named by the league's IDs. How a record
 * came to be known, and its association's token, differ by mode.
 * @param {Map<string, any>} stored
 */
function describeLedger(stored) {
  const nameIds = createIdNamer(stored);
  const described = new Map();
  for (const [key, value] of stored) {
    if (key.startsWith(`${IDENTITY_PREFIX}vendor:`))
      described.set(nameIds(key), nameIds(value.internalId));
    else if (key.startsWith(`${IDENTITY_PREFIX}entity:`))
      described.set(
        nameIds(key),
        JSON.parse(nameIds(JSON.stringify({ vendors: value.vendors, facts: value.facts }))),
      );
    else if (
      key.startsWith(`${IDENTITY_PREFIX}candidate:`) ||
      key.startsWith(`${IDENTITY_PREFIX}status:`)
    )
      described.set(nameIds(key), JSON.parse(nameIds(JSON.stringify(value))));
  }
  return described;
}

/**
 * Each document part's source and time, named by the league's IDs. A part's digest covers its IDs.
 * @param {Map<string, any>} stored
 */
function describeProvenance(stored) {
  const nameIds = createIdNamer(stored);
  return new Map(
    [...stored]
      .filter(([key]) => key.startsWith(PROVENANCE_PREFIX))
      .map(([key, { parts }]) => [
        nameIds(key),
        Object.fromEntries(
          Object.entries(parts).map(([name, { source, at }]) => [nameIds(name), { source, at }]),
        ),
      ]),
  );
}

/**
 * Each part whose saved origin no longer matches the value its document holds.
 * @param {Map<string, any>} stored
 */
async function listStaleOrigins(stored) {
  const stale = [];
  for (const [key, provenance] of stored) {
    if (!key.startsWith(PROVENANCE_PREFIX)) continue;
    const documentKey = key.slice(PROVENANCE_PREFIX.length);
    const parts = DOCUMENT_PARTS[documentKey.split("/")[0]].readParts(stored.get(documentKey));
    for (const name of Object.keys(provenance.parts))
      if (!(await readPartOrigin(provenance, name, parts[name]))) stale.push(`${key} ${name}`);
  }
  return stale;
}

test("a store moved from the league's IDs to minted ones keeps what a store on minted IDs saves, in every document, part and mapping", async (context) => {
  context.mock.timers.enable({ apis: ["Date"], now: NOW });
  const moved = await buildStore("vendor");
  const migration = await moveToMintedIds(moved.ctx.storage);
  const minted = await buildStore("internal");

  assert.ok(migration?.migratedAt, JSON.stringify(migration));
  assert.equal(moved.stored.get(nameIdentityModeKey("wnba")), "internal");
  assert.ok([...moved.stored.keys()].some((key) => key.startsWith(nameGameDetailsKey(""))));
  assert.deepEqual(describeDocuments(moved.stored), describeDocuments(minted.stored));
  assert.deepEqual(describeLedger(moved.stored), describeLedger(minted.stored));
  assert.deepEqual(describeProvenance(moved.stored), describeProvenance(minted.stored));
  assert.deepEqual(await listStaleOrigins(moved.stored), []);
});

test("an old link's league ID opens the record under the minted ID it moved to", async () => {
  const { ctx, stored } = await buildStore("vendor");
  const [leagueGameId] = listGameIdsByDetails(stored);
  const leaguePlayerId = stored.get("rosters/2026-NYL").players[0].id;
  await moveToMintedIds(ctx.storage);

  const recordIds = createRecordIds(
    createIdentityLookup(ctx.storage, "wnba"),
    identityPolicy.vendor,
    identityPolicy.formerVendors,
  );
  const gameId = await recordIds.resolve("game", leagueGameId);
  const playerId = await recordIds.resolve("player", leaguePlayerId);
  assert.ok(isMintedId("game", gameId));
  assert.ok(isMintedId("player", playerId));
  assert.equal(stored.get(nameGameDetailsKey(gameId)).boxScore.id, gameId);
  assert.ok(stored.has(`players/2026-${playerId}`));
  assert.equal(stored.get(nameGameDetailsKey(leagueGameId)), undefined);
  assert.equal(stored.get(`players/2026-${leaguePlayerId}`), undefined);
  assert.equal(await recordIds.nameLeagueId("game", gameId), leagueGameId);
});

test("the documents a game's later reads keep move with its ID, and ESPN's kept match and what names a record the ledger lacks go", async () => {
  const { ctx, stored } = await buildStore("vendor");
  const [gameId, otherGameId] = listGameIdsByDetails(stored);
  const unknownGameId = "1042699999";
  const details = stored.get(nameGameDetailsKey(gameId));
  const scheduled = stored.get(`schedules/${games.season}`).games.find(({ id }) => id === gameId);
  const [player] = details.boxScore.away.players;
  stored.set(nameGameDetailsKey(gameId), {
    ...details,
    boxScore: {
      ...details.boxScore,
      away: {
        ...details.boxScore.away,
        players: [player, { ...player, id: 1999999 }, { ...player, id: null }],
      },
    },
  });
  stored.set(nameHighlightsKey(gameId), { id: gameId, recap: null, clips: [] });
  const matchKey = `${RETIRED_MATCHES}/${gameId}`;
  stored.set(matchKey, {
    id: gameId,
    eventId: "401918020",
    away: scheduled.away.team,
    home: scheduled.home.team,
    start: scheduled.start,
  });
  const ending = { finishedAt: NOW, triedAt: NOW, end: null };
  stored.set(nameStoredFeedKey(GAME_ENDS_KEY), {
    liveIds: [otherGameId, unknownGameId],
    endings: { [gameId]: ending, [unknownGameId]: ending },
  });
  await moveToMintedIds(ctx.storage);

  const lookup = createIdentityLookup(ctx.storage, "wnba");
  const [mintedGameId, mintedOtherGameId, mintedPlayerId] = await Promise.all([
    lookup.read("game", identityPolicy.vendor, gameId),
    lookup.read("game", identityPolicy.vendor, otherGameId),
    lookup.read("player", identityPolicy.vendor, String(player.id)),
  ]);
  assert.deepEqual(
    stored.get(nameGameDetailsKey(mintedGameId)).boxScore.away.players.map(({ id }) => id),
    [mintedPlayerId, null, null],
  );
  assert.deepEqual(stored.get(nameHighlightsKey(mintedGameId)), {
    id: mintedGameId,
    recap: null,
    clips: [],
  });
  assert.equal(stored.get(`${RETIRED_MATCHES}/${mintedGameId}`), undefined);
  assert.deepEqual(stored.get(nameStoredFeedKey(GAME_ENDS_KEY)), {
    liveIds: [mintedOtherGameId],
    endings: { [mintedGameId]: ending },
  });
  for (const key of [nameHighlightsKey(gameId), matchKey]) assert.equal(stored.get(key), undefined);
});

test("what the player job kept of the seasons it filled stays as it was", async () => {
  const { ctx, stored } = await buildStore("vendor");
  const filled = {
    [nameJobKey("players", `${FILLED_PREFIX}2025`)]: "columns averages",
    [nameJobKey("players", ALL_FILLED_KEY)]: "2026 columns averages player-index",
  };
  for (const [key, value] of Object.entries(filled)) stored.set(key, value);
  const migration = await moveToMintedIds(ctx.storage);

  assert.ok(migration?.migratedAt, JSON.stringify(migration));
  for (const [key, value] of Object.entries(filled)) assert.equal(stored.get(key), value);
});

test("a store with a document no rule names keeps every record as it was", async () => {
  const { ctx, stored } = await buildStore("vendor");
  stored.set("lineups/2026", { players: [] });
  const before = structuredClone([...stored]);
  const migration = await moveToMintedIds(ctx.storage);

  assert.equal(migration?.refusal, "unknown-record");
  assert.deepEqual(migration?.kinds, ["lineups/<n>"]);
  assert.deepEqual(
    [...stored].filter(([key]) => key !== IDENTITY_MIGRATION_KEY),
    before.filter(([key]) => key !== IDENTITY_MIGRATION_KEY),
  );
});
