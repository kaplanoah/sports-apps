import test from "node:test";
import assert from "node:assert/strict";
import {
  createIdentityLookup,
  createRecordIds,
  IDENTITY_UNREGISTERED_PREFIX,
} from "../shared/worker/identity.js";
import { createDurableObjectContext } from "./durable-object-context.js";
import { isMintedId } from "../shared/page/store-path.js";

const GAME = "g_00000000000a";
const PLAYER = "p_00000000000a";
const FORMER_GAME = { away: "NYL", home: "LVA", start: "2026-06-01T23:00:00Z", season: 2026 };
const FORMER_PLAYER = {
  firstName: "Alex",
  lastName: "Jones",
  team: "NYL",
  number: "12",
  birthdate: "1998-03-15",
  season: 2026,
};

const createLookup = (storage, formerVendors = ["league"]) =>
  createIdentityLookup(storage, "wnba", { readNativeVendor: async () => "espn", formerVendors });

/**
 * A ledger holding one game and one player the former vendor alone names.
 * @param {ReturnType<typeof createLookup>} lookup
 */
async function saveFormerRecords(lookup) {
  await lookup.save([
    {
      type: "game",
      vendor: "league",
      vendorId: "1022600001",
      internalId: GAME,
      facts: FORMER_GAME,
      evidence: { method: "existing-id" },
    },
    {
      type: "player",
      vendor: "league",
      vendorId: "1628888",
      internalId: PLAYER,
      facts: FORMER_PLAYER,
      evidence: { method: "existing-id" },
    },
  ]);
}

test("a record a former vendor names keeps its ID once the native vendor first names it", async () => {
  const { ctx } = createDurableObjectContext();
  const lookup = createLookup(ctx.storage);
  await saveFormerRecords(lookup);
  const games = await lookup.nameStoreIds("game", [
    { vendorId: "401700001", facts: { ...FORMER_GAME, start: "2026-06-01T23:30:00Z" } },
  ]);
  const players = await lookup.nameStoreIds("player", [
    { vendorId: "4433402", facts: { ...FORMER_PLAYER, team: "LVA", number: "3" } },
  ]);
  assert.equal(games.get("401700001"), GAME);
  assert.equal(players.get("4433402"), PLAYER);
  assert.equal(await lookup.read("game", "espn", "401700001"), GAME);
  assert.equal(await lookup.read("player", "espn", "4433402"), PLAYER);
  assert.equal(await lookup.read("game", "league", "1022600001"), GAME);
});

test("a record a batch names twice is matched once, by every fact each names", async () => {
  const { ctx } = createDurableObjectContext();
  const lookup = createLookup(ctx.storage);
  await saveFormerRecords(lookup);
  const { firstName, lastName, season, ...rest } = FORMER_PLAYER;
  const players = await lookup.nameStoreIds("player", [
    { vendorId: "4433402", facts: { firstName, lastName, season } },
    { vendorId: "4433402", facts: rest },
  ]);
  assert.deepEqual([...players], [["4433402", PLAYER]]);
});

test("a native record that matches no former record, or not confidently, takes a minted ID", async () => {
  const { ctx } = createDurableObjectContext();
  const lookup = createLookup(ctx.storage);
  await saveFormerRecords(lookup);
  const players = await lookup.nameStoreIds("player", [
    { vendorId: "other-birthdate", facts: { ...FORMER_PLAYER, birthdate: "1999-01-01" } },
  ]);
  const games = await lookup.nameStoreIds("game", [
    { vendorId: "first-of-two", facts: FORMER_GAME },
    { vendorId: "second-of-two", facts: { ...FORMER_GAME, start: "2026-06-01T17:00:00Z" } },
  ]);
  for (const id of [...players.values(), ...games.values()])
    assert.ok(isMintedId(id[0] === "g" ? "game" : "player", id));
  assert.notEqual(players.get("other-birthdate"), PLAYER);
  assert.ok(![...games.values()].includes(GAME));
});

test("a former record the native vendor already names is never taken by another of its records", async () => {
  const { ctx } = createDurableObjectContext();
  const lookup = createLookup(ctx.storage);
  await saveFormerRecords(lookup);
  const first = await lookup.nameStoreIds("player", [{ vendorId: "first", facts: FORMER_PLAYER }]);
  const second = await lookup.nameStoreIds("player", [
    { vendorId: "second", facts: FORMER_PLAYER },
  ]);
  assert.equal(first.get("first"), PLAYER);
  assert.notEqual(second.get("second"), PLAYER);
});

test("a league with no former vendor mints every record its native vendor first names", async () => {
  const { ctx } = createDurableObjectContext();
  const lookup = createLookup(ctx.storage, []);
  await saveFormerRecords(lookup);
  const games = await lookup.nameStoreIds("game", [{ vendorId: "401700001", facts: FORMER_GAME }]);
  assert.notEqual(games.get("401700001"), GAME);
  assert.ok(isMintedId("game", games.get("401700001")));
});

test("a record a former vendor alone names stays registered for the native vendor's facts", async () => {
  const { ctx, stored } = createDurableObjectContext();
  const update = { type: "game", vendor: "espn", internalId: GAME, facts: { isCupFinal: false } };
  const former = createLookup(ctx.storage);
  await saveFormerRecords(former);
  const { results } = await former.updateRegisteredFacts([update]);
  assert.equal(results[0].missing, false);
  const source = { key: "seasons/2026", rejected: 0 };
  const unregistered = `${IDENTITY_UNREGISTERED_PREFIX}${encodeURIComponent(source.key)}`;
  await former.recordRegistrationCheck("game", "espn", GAME, source);
  assert.equal(stored.get(unregistered) ?? 0, 0);
  const unknown = createLookup(ctx.storage, []);
  assert.equal((await unknown.updateRegisteredFacts([update])).results[0].missing, true);
  await unknown.recordRegistrationCheck("game", "espn", GAME, source);
  assert.equal(stored.get(unregistered), 1);
});

test("a former vendor's ID still resolves to the record it names", async () => {
  const { ctx } = createDurableObjectContext();
  const lookup = createLookup(ctx.storage);
  await saveFormerRecords(lookup);
  const ids = createRecordIds(lookup, "espn", ["league"]);
  assert.equal(await ids.resolve("game", "1022600001"), GAME);
  assert.equal(await ids.resolve("player", "1628888"), PLAYER);
  assert.equal(await createRecordIds(lookup, "espn").resolve("game", "1022600001"), "1022600001");
});
