import test from "node:test";
import assert from "node:assert/strict";
import { createIdentityDocuments } from "../../../shared/worker/identity-documents.js";
import { createIdentityLookup } from "../../../shared/worker/identity.js";
import {
  createRequestBudget,
  RequestBudgetExhausted,
} from "../../../shared/worker/request-budget.js";
import { createDurableObjectContext } from "../../../tests/durable-object-context.js";
import { identityPolicy } from "../worker/src/identity-policy.js";
import {
  createEspnGameReader,
  nameScoreboardRequest,
  nameSummaryRequest,
} from "../worker/src/adapters/lead.js";
import {
  OPAQUE_GAMES,
  OPAQUE_PLAYER,
  describeLedgerObservations,
  describeEspnIdentities,
} from "./opaque-identity-fixtures.js";

async function createMappedGames() {
  const { ctx, stored } = createDurableObjectContext();
  const identities = createIdentityDocuments(ctx.storage, identityPolicy);
  await identities.lookup.save(describeLedgerObservations());
  return { ctx, stored, identities };
}

/** @param {any} identities @param {(typeof OPAQUE_GAMES)[number]} game */
const disputeEspnAssociation = (identities, game) =>
  identities.lookup.save([
    {
      type: "game",
      internalId: game.id,
      vendor: "espn",
      vendorId: game.espnId,
      disputed: true,
      evidence: { method: "existing-id" },
    },
  ]);

/** @param {ReturnType<typeof createRequestBudget>} budget @param {any} identityLookup */
const createReader = (budget, identityLookup) =>
  createEspnGameReader({ fetchImpl: budget.fetchImpl, identityLookup });

/** @param {string[]} requests @param {number} limit */
const createSummaryBudget = (requests, limit) =>
  createRequestBudget(async (url) => {
    requests.push(url);
    return Response.json({ source: "fixture-summary" });
  }, limit);

test("opaque WNBA records keep explicit facts under minted IDs that ESPN's and the league's former IDs name", async () => {
  const { identities } = await createMappedGames();
  for (const game of OPAQUE_GAMES) {
    assert.notEqual(game.id, game.leagueId);
    assert.notEqual(game.id, game.espnId);
    assert.equal(await identities.lookup.read("game", "espn", game.espnId), game.id);
    assert.equal(await identities.lookup.read("game", "wnba", game.leagueId), game.id);
    const entry = await identities.lookup.readEntry("game", game.id);
    assert.deepEqual(entry.facts, game.facts);
    assert.deepEqual(entry.vendors, { espn: game.espnId, wnba: game.leagueId });
  }
  for (const vendorId of [OPAQUE_PLAYER.espnId, OPAQUE_PLAYER.leagueId])
    assert.equal(
      await identities.lookup.read(
        "player",
        vendorId === OPAQUE_PLAYER.espnId ? "espn" : "wnba",
        vendorId,
      ),
      OPAQUE_PLAYER.id,
    );
});

test("the summary reader names each opaque game's ESPN event from the ledger, reading no scoreboard", async () => {
  const { identities } = await createMappedGames();
  const requests = [];
  const budget = createSummaryBudget(requests, OPAQUE_GAMES.length);
  const reader = createReader(budget, identities.lookup);
  for (const game of OPAQUE_GAMES) {
    const summary = await reader.fetchSummary({ id: game.id, ...game.facts });
    assert.deepEqual(summary, { source: "fixture-summary" });
  }
  assert.deepEqual(
    requests,
    OPAQUE_GAMES.map((game) => nameSummaryRequest(game.espnId)),
  );
  assert.equal(budget.remaining(), 0);
});

test("ESPN's game identities add no second association, problem or record to a mapped or cold WNBA store", async () => {
  const createColdStore = async () => createDurableObjectContext();
  for (const createStore of [createMappedGames, createColdStore]) {
    const { ctx, stored } = await createStore();
    const before = structuredClone([...stored]);
    const identities = createIdentityDocuments(ctx.storage, identityPolicy);
    await identities.saveVendorGames([
      describeEspnIdentities()[0],
      { ...describeEspnIdentities()[1], home: "NYL" },
    ]);
    assert.deepEqual([...stored], before);
    const status = await identities.readStatus();
    assert.equal(status.unmatched, 0);
    assert.equal(status.disputed, 0);
  }
});

test("a disputed ESPN association keeps its opaque match and facts while recording its dispute", async () => {
  const { identities } = await createMappedGames();
  const [game] = OPAQUE_GAMES;
  await disputeEspnAssociation(identities, game);
  assert.equal(await identities.lookup.read("game", "espn", game.espnId), game.id);
  const entry = await identities.lookup.readEntry("game", game.id);
  assert.equal(entry.vendors.espn, game.espnId);
  assert.deepEqual(entry.facts, game.facts);
  assert.equal((await identities.lookup.readStatus()).disputed, 1);
  assert.deepEqual(await identities.lookup.readProblems(10, ["espn"]), {
    problems: [{ vendor: "espn", type: "game", id: game.espnId, problem: "disputed" }],
    truncated: false,
  });
});

test("strict WNBA eligibility stays quarantined through an agreeing replay and rejects old restored tokens", async () => {
  const { ctx, identities } = await createMappedGames();
  const [game] = OPAQUE_GAMES;
  const original = await identities.lookup.readEligible("game", "espn", game.espnId);
  assert.ok(original);
  await disputeEspnAssociation(identities, game);
  assert.equal(await identities.lookup.readEligible("game", "espn", game.espnId), null);
  const restarted = createIdentityDocuments(ctx.storage, identityPolicy);
  await restarted.lookup.save(describeLedgerObservations());
  assert.equal(await restarted.lookup.readEligible("game", "espn", game.espnId), null);
  assert.equal((await restarted.lookup.readStatus()).disputed, 1);
  await restarted.lookup.save([
    {
      type: "game",
      internalId: game.id,
      vendor: "espn",
      vendorId: game.espnId,
      decisive: true,
      evidence: { method: "existing-id" },
    },
  ]);
  const restored = await restarted.lookup.readEligible("game", "espn", game.espnId);
  assert.equal(restored.internalId, original.internalId);
  assert.notEqual(restored.associationToken, original.associationToken);
  assert.equal(
    await ctx.storage.transaction((transaction) =>
      restarted.lookup.validateGuards(transaction, [original]),
    ),
    false,
  );
  assert.equal(
    await ctx.storage.transaction((transaction) =>
      restarted.lookup.validateGuards(transaction, [restored]),
    ),
    true,
  );
});

test("an exhausted store request budget stops an opaque summary read without losing its match", async () => {
  const { stored, identities } = await createMappedGames();
  const saved = structuredClone([...stored]);
  const requests = [];
  const reader = createReader(createSummaryBudget(requests, 1), identities.lookup);
  const [first, second] = OPAQUE_GAMES;
  await reader.fetchSummary({ id: first.id, ...first.facts });
  await assert.rejects(
    reader.fetchSummary({ id: second.id, ...second.facts }),
    RequestBudgetExhausted,
  );
  assert.deepEqual(requests, [nameSummaryRequest(first.espnId)]);
  assert.deepEqual([...stored], saved);
});

test("the summary reader finds a game on its day's scoreboard while the ledger holds no eligible ESPN event for it", async () => {
  const { identities } = await createMappedGames();
  const [game] = OPAQUE_GAMES;
  await disputeEspnAssociation(identities, game);
  const unlisted = { id: "g_000000000000", ...OPAQUE_GAMES[1].facts };
  for (const asked of [{ id: game.id, ...game.facts }, unlisted]) {
    const requests = [];
    const reader = createReader(createSummaryBudget(requests, 2), identities.lookup);
    await reader.fetchSummary(asked);
    assert.deepEqual(requests, [nameScoreboardRequest(asked.start)]);
  }
});

test("opaque WNBA mapping reads remain scoped to league, vendor and entity type", async () => {
  const { ctx, identities } = await createMappedGames();
  const otherLeague = createIdentityLookup(ctx.storage, "nba");
  for (const game of OPAQUE_GAMES) {
    assert.equal(await otherLeague.read("game", "espn", game.espnId), null);
    assert.equal(await identities.lookup.read("player", "espn", game.espnId), null);
    assert.equal(await identities.lookup.read("game", "balldontlie", game.espnId), null);
    assert.equal(await identities.lookup.read("game", "wnba", game.id), null);
  }
});

test("opaque match and identity reads make no vendor requests or storage changes", async () => {
  const { ctx, stored } = await createMappedGames();
  const identities = createIdentityDocuments(ctx.storage, identityPolicy);
  const before = structuredClone([...stored]);
  for (const game of OPAQUE_GAMES) {
    const internalId = await identities.lookup.read("game", "espn", game.espnId);
    const entry = await identities.lookup.readEntry("game", internalId);
    assert.equal(entry.vendors.wnba, game.leagueId);
    assert.equal(await identities.lookup.readVendorId("game", "espn", internalId), game.espnId);
  }
  assert.deepEqual([...stored], before);
});
