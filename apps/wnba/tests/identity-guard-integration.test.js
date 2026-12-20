import test from "node:test";
import assert from "node:assert/strict";
import { createDurableObjectContext } from "../../../tests/durable-object-context.js";
import { createDeferred } from "../../../tests/deferred.js";
import { createDocs } from "../../../tests/job-context.js";
import { createBrowserKeys, readPushMessage } from "../../../tests/push-reader.js";
import { wnba } from "../worker/src/espn-season.js";
import { listReminderGames, saveSnapshot } from "../worker/src/season-updater.js";
import { SeasonStore } from "../worker/src/store.js";
import { nameSchedulePath, nameSeasonPath } from "../../../shared/page/store-path.js";
import { SEASON } from "./espn-fake.js";

// The Finals' Game 7, the day before it, with the series tied.
const EVENT_ID = "401918311";
const LEAGUE_GAME_ID = "1042600132";
const GAME_ID = `game-${EVENT_ID}`;
const BEFORE_GAME = Date.parse("2026-10-31T12:00:00.000Z");
const SEASON_KEY = nameSeasonPath(2026);
const SCHEDULE_KEY = nameSchedulePath(2026);
const PUSH_ENDPOINT = "https://web.push.apple.com/wnba-fixture";

const MONTHS = Object.values(SEASON.months);
const GAME_IDS = new Map(
  MONTHS.flatMap((month) => month.events).map((event) => [event.id, `game-${event.id}`]),
);

/** @param {any[]} months @param {number} now */
const buildSeason = (months, now) =>
  wnba.buildSnapshot(
    { espn: wnba.readEspnSeason(months, []), standings: SEASON.standings },
    { season: 2026, gameIds: GAME_IDS, now },
  );

function listMonthsBeforeGame() {
  const months = structuredClone(MONTHS);
  const event = months.flatMap((month) => month.events).find((each) => each.id === EVENT_ID);
  const [competition] = event.competitions;
  competition.status = { period: 0, type: { state: "pre", completed: false, shortDetail: "" } };
  for (const side of competition.competitors) delete side.score;
  for (const team of competition.series.competitors) team.wins = 3;
  return months;
}

// The game as the store saves it once ESPN has it final.
async function readFinalGame() {
  const docs = createDocs();
  await saveSnapshot(docs, buildSeason(MONTHS, Date.parse("2026-11-01T03:00:00.000Z")));
  const season = await docs.read(SEASON_KEY);
  return season.games.find((/** @type {any} */ game) => game.id === GAME_ID);
}

// The game's associations: ESPN's event, which names it, and the league's former ID.
const describeAssociations = () =>
  [
    { vendor: "espn", vendorId: EVENT_ID },
    { vendor: "wnba", vendorId: LEAGUE_GAME_ID },
  ].map((association) => ({
    type: "game",
    internalId: GAME_ID,
    ...association,
    evidence: { method: "existing-id" },
  }));

async function createWnbaFixtureStore() {
  const { ctx } = createDurableObjectContext();
  const clock = { now: BEFORE_GAME };
  const snapshot = buildSeason(listMonthsBeforeGame(), clock.now);
  const sent = [];
  const upstream = { snapshot, failVerification: false, reads: [] };
  const createStore = () =>
    new SeasonStore(
      ctx,
      {},
      {
        now: () => clock.now,
        createLoadSnapshot:
          () =>
          async (season, { verify = false } = {}) => {
            upstream.reads.push({ season, verify });
            if (verify && upstream.failVerification)
              throw new Error("Fixture verification unavailable");
            return upstream.snapshot;
          },
        fetchImpl: async (input, init) => {
          assert.equal(String(input), PUSH_ENDPOINT, "No vendor reads belong to this fixture");
          sent.push(init.body);
          return new Response(null, { status: 201 });
        },
      },
    );
  const store = createStore();
  const lookup = store.identities.lookup;
  const [association] = describeAssociations();
  await lookup.save(describeAssociations());
  await store.saveSeason(snapshot);
  const guard = await lookup.readEligible("game", "espn", EVENT_ID);
  assert.ok(guard);
  const previous = await store.docs.read(SEASON_KEY);
  const finalGame = await readFinalGame();
  assert.equal(previous.games.find((game) => game.id === GAME_ID).state, "pre");
  assert.equal(finalGame.state, "final");
  const candidate = {
    ...previous,
    games: previous.games.map((game) => (game.id === GAME_ID ? finalGame : game)),
  };
  return {
    clock,
    ctx,
    upstream,
    createStore,
    store,
    lookup,
    snapshot,
    guard,
    previous,
    candidate,
    association,
    sent,
  };
}

test("guarded WNBA season publication retains the document through quarantine and old-token restoration", async () => {
  const { store, lookup, guard, previous, candidate, association } = await createWnbaFixtureStore();
  await lookup.save([{ ...association, disputed: true }]);
  assert.equal(
    await store.docs.replaceIfUnchanged(SEASON_KEY, previous, candidate, {
      identityGuards: [guard],
    }),
    false,
  );
  assert.deepEqual(await store.docs.read(SEASON_KEY), previous);
  await lookup.save([{ ...association, decisive: true }]);
  assert.equal(
    await store.docs.replaceIfUnchanged(SEASON_KEY, previous, candidate, {
      identityGuards: [guard],
    }),
    false,
  );
  const restored = await lookup.readEligible("game", association.vendor, association.vendorId);
  assert.equal(
    await store.docs.replaceIfUnchanged(SEASON_KEY, previous, candidate, {
      identityGuards: [restored],
    }),
    true,
  );
  const published = await store.docs.read(SEASON_KEY);
  assert.deepEqual(published, candidate);
  assert.deepEqual(published.standings, previous.standings);
  assert.deepEqual(
    published.games.filter((game) => game.id !== GAME_ID),
    previous.games.filter((game) => game.id !== GAME_ID),
  );
});

test("a WNBA association revoked while a canonical write waits cannot publish its old decision", async () => {
  const { store, lookup, guard, previous, candidate, association } = await createWnbaFixtureStore();
  const release = createDeferred();
  store.docUpdates.set(SEASON_KEY, release.promise);
  const publishing = store.docs.replaceIfUnchanged(SEASON_KEY, previous, candidate, {
    identityGuards: [guard],
  });
  try {
    await lookup.save([{ ...association, disputed: true }]);
  } finally {
    release.resolve(undefined);
  }
  assert.equal(await publishing, false);
  assert.deepEqual(await store.docs.read(SEASON_KEY), previous);
});

// Guards start on the adapter's snapshot, so they reach the reminder facts only through the
// league's own selector and the store's writer.
function addSourceGuards(snapshot, identityGuards) {
  const addGuards = (games) =>
    games.map((game) => (game.id === GAME_ID ? { ...game, identityGuards } : game));
  return {
    ...snapshot,
    games: addGuards(snapshot.games),
    nearestGames: addGuards(snapshot.nearestGames),
    schedule: addGuards(snapshot.schedule),
  };
}

async function subscribe(store) {
  const keys = await createBrowserKeys();
  const response = await store.push.serveRequest(
    new Request("https://wnba.example/push/subscription", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        endpoint: PUSH_ENDPOINT,
        keys: { p256dh: keys.p256dh, auth: keys.auth },
        preferences: {
          updates: false,
          reminders: true,
          minutes: 60,
          timeZone: "America/New_York",
        },
      }),
    }),
    "/push/subscription",
  );
  assert.equal(response.status, 204);
  return keys;
}

async function readReceipt(store) {
  const device = [...(await store.push.listSubscriptions()).values()][0];
  return device.reminderReceipts[GAME_ID];
}

async function prepareGuardedReminders() {
  const fixture = await createWnbaFixtureStore();
  const { store, lookup, snapshot, guard, upstream } = fixture;
  const former = await lookup.readEligible("game", "wnba", LEAGUE_GAME_ID);
  assert.ok(former);
  const guards = [guard, former];
  upstream.snapshot = addSourceGuards(snapshot, guards);
  await store.updateSeason();
  const keys = await subscribe(store);
  await store.updateSeason();
  const candidate = listReminderGames(upstream.snapshot).find((game) => game.id === GAME_ID);
  assert.ok("identityGuards" in candidate);
  assert.deepEqual(candidate.identityGuards, guards);
  fixture.clock.now = candidate.start - 60 * 60_000;
  return { ...fixture, keys, guards };
}

test("the WNBA writer keeps source guards in reminder facts and out of page documents", async () => {
  const { ctx, store, guards, snapshot, upstream } = await prepareGuardedReminders();
  await store.verifyReminderGames();
  const facts = await ctx.storage.get("push:reminder-games");
  assert.deepEqual(facts.games.find((game) => game.id === GAME_ID).identityGuards, guards);
  assert.ok(Number.isFinite(facts.verifiedAt));
  for (const key of [SEASON_KEY, SCHEDULE_KEY]) {
    const doc = await store.docs.read(key);
    assert.ok(doc, key);
    assert.doesNotMatch(JSON.stringify(doc), /identityGuards|associationToken/);
  }
  assert.ok(upstream.reads.some((read) => read.verify));
  assert.ok(upstream.reads.some((read) => !read.verify));
  const unguarded = listReminderGames(snapshot);
  assert.ok(unguarded.length);
  assert.ok(unguarded.every((game) => !Object.hasOwn(game, "identityGuards")));
});

for (const vendor of ["espn", "wnba"]) {
  test(`a disputed ${vendor.toUpperCase()} association blocks the WNBA claim until a fresh restored guard arrives`, async () => {
    const { createStore, store, lookup, upstream, snapshot, sent, keys, guards } =
      await prepareGuardedReminders();
    const guard = guards.find((candidate) => candidate.vendor === vendor);
    const association = {
      type: "game",
      vendor,
      vendorId: guard.vendorId,
      internalId: guard.internalId,
      evidence: { method: "existing-id" },
    };
    await store.verifyReminderGames();
    const updateDevice = store.push.updateDevice;
    let disputedAtClaim = 0;
    store.push.updateDevice = async (key, change, deviceId, claimGuard) => {
      if (claimGuard && !disputedAtClaim) {
        disputedAtClaim += 1;
        await lookup.save([{ ...association, disputed: true }]);
      }
      return updateDevice(key, change, deviceId, claimGuard);
    };
    await store.reminders.checkDue();
    assert.equal(disputedAtClaim, 1);
    assert.equal(sent.length, 0);
    assert.equal((await readReceipt(store)).attempts, 0);
    assert.equal(await lookup.readEligible("game", association.vendor, association.vendorId), null);

    // Ordinary ingestion must not reconcile a disputed association through agreeing evidence.
    await store.updateSeason();
    assert.equal(await lookup.readEligible("game", association.vendor, association.vendorId), null);
    await store.reminders.checkDue();
    assert.equal(sent.length, 0);
    assert.equal((await readReceipt(store)).attempts, 0);

    await lookup.save([{ ...association, decisive: true }]);
    const restored = await lookup.readEligible("game", association.vendor, association.vendorId);
    assert.equal(restored.internalId, guard.internalId);
    assert.notEqual(restored.associationToken, guard.associationToken);
    await store.verifyReminderGames();
    await store.reminders.checkDue();
    assert.equal(sent.length, 0, "A fresh read carrying the old token still cannot claim");
    assert.equal((await readReceipt(store)).attempts, 0);

    upstream.snapshot = addSourceGuards(
      snapshot,
      await Promise.all(
        guards.map((candidate) =>
          lookup.readEligible("game", candidate.vendor, candidate.vendorId),
        ),
      ),
    );
    await store.verifyReminderGames();
    const verifiedReads = upstream.reads.filter((read) => read.verify).length;
    // A second store on the same storage delivers alongside, since one store's checks share a run.
    await Promise.all([store.reminders.checkDue(), createStore().reminders.checkDue()]);
    assert.equal(sent.length, 1);
    assert.equal(upstream.reads.filter((read) => read.verify).length, verifiedReads);
    const receipt = await readReceipt(store);
    assert.equal(receipt.state, "sent");
    assert.equal(receipt.attempts, 1);
    const payload = await readPushMessage(sent[0], keys);
    assert.equal(payload.game, GAME_ID);
    assert.doesNotMatch(JSON.stringify(payload), /identityGuards|associationToken/);
  });
}

test("failed WNBA fresh verification retains guarded facts without spending a send attempt", async () => {
  const { ctx, store, upstream, sent, guards } = await prepareGuardedReminders();
  upstream.failVerification = true;
  await store.reminders.checkDue();
  let facts = await ctx.storage.get("push:reminder-games");
  assert.equal(facts.verifiedAt, null);
  assert.deepEqual(facts.games.find((game) => game.id === GAME_ID).identityGuards, guards);
  assert.equal(sent.length, 0);
  assert.equal((await readReceipt(store)).attempts, 0);
  upstream.failVerification = false;
  await store.reminders.checkDue();
  facts = await ctx.storage.get("push:reminder-games");
  assert.ok(Number.isFinite(facts.verifiedAt));
  assert.equal(sent.length, 1);
});

for (const identityGuards of [[], null]) {
  test(`an explicit ${JSON.stringify(identityGuards)} WNBA guard survives selection and fails closed`, async () => {
    const { ctx, store, upstream, snapshot, sent } = await prepareGuardedReminders();
    upstream.snapshot = addSourceGuards(snapshot, identityGuards);
    await store.verifyReminderGames();
    const facts = await ctx.storage.get("push:reminder-games");
    assert.deepEqual(
      facts.games.find((game) => game.id === GAME_ID).identityGuards,
      identityGuards,
    );
    await store.reminders.checkDue();
    assert.equal(sent.length, 0);
    assert.equal((await readReceipt(store)).attempts, 0);
  });
}
