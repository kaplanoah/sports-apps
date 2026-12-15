import test from "node:test";
import assert from "node:assert/strict";
import {
  describePartOrigins,
  nameProvenanceKey,
  readPartOrigin,
  recordPartOrigins,
} from "../shared/worker/part-provenance.js";
import { listSourceOrder, mergeDocument, mergeSourceParts } from "../shared/worker/source-merge.js";
import { createDurableObjectContext } from "./durable-object-context.js";
import { createDocs } from "./job-context.js";
import { SeasonStore as MlbSeasonStore } from "../apps/mlb/worker/src/store.js";
import { SeasonStore as WnbaSeasonStore } from "../apps/wnba/worker/src/store.js";

const EARLIER = "2026-07-01T23:00:00.000Z";
const LATER = "2026-07-02T01:30:00.000Z";
const KEY = "seasons/2026";
const GAME = "games/1022600101";
const STANDINGS = [{ team: "NYL", wins: 20, losses: 4 }];
const ESPN_STANDINGS = [{ team: "NYL", wins: 21, losses: 4 }];
const PREVIEW = { state: "pre", away: { score: 0 }, home: { score: 0 } };
const LIVE = { state: "live", away: { score: 40 }, home: { score: 38 } };
const FINAL = { state: "final", away: { score: 81 }, home: { score: 77 } };
const CORRECTED = { state: "final", away: { score: 81 }, home: { score: 79 } };
const GUARD = { type: "game", vendor: "espn", vendorId: "401700101" };
const OTHER_GUARD = { type: "game", vendor: "espn", vendorId: "401700102" };

const PROGRESS = { pre: 0, live: 1, final: 2 };

/** @type {import("../shared/worker/source-merge.js").MergeRules} */
const RULES = {
  order: listSourceOrder("wnba"),
  readProgress: (name, value) =>
    name.startsWith("games/") ? PROGRESS[/** @type {any} */ (value).state] : 0,
  isSettled: (name, value) =>
    name.startsWith("games/") && /** @type {any} */ (value).state === "final",
};

/**
 * Provenance naming each part's source as of `at`.
 * @param {Record<string, unknown>} parts
 * @param {Record<string, string>} sources
 */
const recordOrigins = async (parts, sources, at = EARLIER) =>
  recordPartOrigins(null, await describePartOrigins(parts, sources, at));

/**
 * @param {Record<string, unknown>} saved
 * @param {any[]} answers
 * @param {any} [provenance]
 */
const merge = (saved, answers, provenance = null) =>
  mergeSourceParts({ saved, provenance, answers, rules: RULES });

test("the league's own answer ranks first, then ESPN's, then Balldontlie's", () => {
  assert.deepEqual(listSourceOrder("wnba"), ["wnba", "espn", "balldontlie"]);
  assert.deepEqual(listSourceOrder("mlb"), ["mlb", "espn", "balldontlie"]);
});

test("each part takes the highest-ranked fresh answer, which outranks the saved part", async () => {
  const merged = await merge({ standings: STANDINGS, [GAME]: PREVIEW }, [
    {
      source: "balldontlie",
      parts: { [GAME]: { ...LIVE, home: { score: 1 } } },
      guards: { [GAME]: [] },
    },
    {
      source: "espn",
      parts: { standings: ESPN_STANDINGS, [GAME]: LIVE },
      guards: { standings: [], [GAME]: [GUARD] },
    },
    { source: "wnba", parts: { standings: STANDINGS } },
  ]);
  assert.deepEqual(merged.parts, { standings: STANDINGS, [GAME]: LIVE });
  assert.deepEqual(merged.sources, { standings: "wnba", [GAME]: "espn" });
  assert.deepEqual(merged.identityGuards, [GUARD]);
});

test("a backup's answer counts for a part only with its identity guards, and a source off the list never", async () => {
  const saved = { standings: STANDINGS, [GAME]: PREVIEW };
  const unguarded = await merge(saved, [
    {
      source: "espn",
      parts: { standings: ESPN_STANDINGS, [GAME]: LIVE },
      guards: { standings: [] },
    },
    { source: "unknown", parts: { [GAME]: FINAL }, guards: { [GAME]: [] } },
  ]);
  assert.deepEqual(unguarded.parts, { standings: ESPN_STANDINGS, [GAME]: PREVIEW });
  assert.deepEqual(unguarded.sources, { standings: "espn" });
});

test("a part never goes back, and the next source that doesn't take it back answers", async () => {
  const merged = await merge({ [GAME]: LIVE }, [
    { source: "wnba", parts: { [GAME]: PREVIEW } },
    { source: "espn", parts: { [GAME]: FINAL }, guards: { [GAME]: [GUARD] } },
  ]);
  assert.deepEqual(merged.parts, { [GAME]: FINAL });
  assert.deepEqual(merged.sources, { [GAME]: "espn" });
  const kept = await merge({ [GAME]: LIVE }, [{ source: "wnba", parts: { [GAME]: PREVIEW } }]);
  assert.deepEqual(kept.parts, { [GAME]: LIVE });
  assert.deepEqual(kept.sources, {});
});

test("a settled part changes only by a source ranked at least as high as the one that gave it", async () => {
  const fromLeague = await recordOrigins({ [GAME]: FINAL }, { [GAME]: "wnba" });
  const espnCorrection = {
    source: "espn",
    parts: { [GAME]: CORRECTED },
    guards: { [GAME]: [GUARD] },
  };
  const kept = await merge({ [GAME]: FINAL }, [espnCorrection], fromLeague);
  assert.deepEqual(kept.parts, { [GAME]: FINAL });
  assert.deepEqual(kept.identityGuards, []);
  const unknown = await merge({ [GAME]: FINAL }, [espnCorrection]);
  assert.deepEqual(unknown.parts, { [GAME]: FINAL });
  const leagueCorrection = await merge(
    { [GAME]: FINAL },
    [{ source: "wnba", parts: { [GAME]: CORRECTED } }],
    fromLeague,
  );
  assert.deepEqual(leagueCorrection.parts, { [GAME]: CORRECTED });
  const fromEspn = await recordOrigins({ [GAME]: FINAL }, { [GAME]: "espn" });
  const selfCorrection = await merge({ [GAME]: FINAL }, [espnCorrection], fromEspn);
  assert.deepEqual(selfCorrection.parts, { [GAME]: CORRECTED });
  assert.deepEqual(selfCorrection.sources, { [GAME]: "espn" });
  const balldontlie = await merge(
    { [GAME]: FINAL },
    [{ source: "balldontlie", parts: { [GAME]: { ...CORRECTED } }, guards: { [GAME]: [] } }],
    fromEspn,
  );
  assert.deepEqual(balldontlie.parts, { [GAME]: FINAL });
  const fromRetired = await recordOrigins({ [GAME]: FINAL }, { [GAME]: "retired" });
  const overRetired = await merge(
    { [GAME]: FINAL },
    [{ source: "balldontlie", parts: { [GAME]: CORRECTED }, guards: { [GAME]: [] } }],
    fromRetired,
  );
  assert.deepEqual(overRetired.parts, { [GAME]: CORRECTED });
});

test("a lower source agreeing with a part leaves the part's origin to the higher source that gave it", async () => {
  const fromLeague = await recordOrigins({ [GAME]: FINAL }, { [GAME]: "wnba" });
  const espn = { source: "espn", parts: { [GAME]: FINAL }, guards: { [GAME]: [GUARD] } };
  assert.deepEqual((await merge({ [GAME]: FINAL }, [espn], fromLeague)).sources, {});
  assert.deepEqual((await merge({ [GAME]: FINAL }, [espn])).sources, {});
  const confirmed = await merge({ [GAME]: FINAL }, [{ source: "wnba", parts: { [GAME]: FINAL } }]);
  assert.deepEqual(confirmed.sources, { [GAME]: "wnba" });
  const liveFromLeague = await recordOrigins({ [GAME]: LIVE }, { [GAME]: "wnba" });
  const agreeing = await merge(
    { [GAME]: LIVE },
    [{ ...espn, parts: { [GAME]: LIVE } }],
    liveFromLeague,
  );
  assert.deepEqual(agreeing, { parts: { [GAME]: LIVE }, sources: {}, identityGuards: [] });
  const fromEspn = await recordOrigins({ [GAME]: LIVE }, { [GAME]: "espn" });
  assert.deepEqual(
    (await merge({ [GAME]: LIVE }, [{ ...espn, parts: { [GAME]: LIVE } }], fromEspn)).sources,
    {
      [GAME]: "espn",
    },
  );
});

test("the guards of every part a backup gave are kept once each", async () => {
  const merged = await merge({}, [
    {
      source: "espn",
      parts: { [GAME]: LIVE, "games/1022600102": PREVIEW, standings: ESPN_STANDINGS },
      guards: {
        [GAME]: [GUARD, OTHER_GUARD],
        "games/1022600102": [{ ...OTHER_GUARD }],
        standings: [],
      },
    },
  ]);
  assert.deepEqual(merged.identityGuards, [GUARD, OTHER_GUARD]);
});

test("a complete answer takes away the parts it leaves out, but not a settled part from above it", async () => {
  const saved = { standings: STANDINGS, [GAME]: FINAL, "games/1022600102": PREVIEW };
  const fromLeague = await recordOrigins(saved, { [GAME]: "wnba" });
  const espn = {
    source: "espn",
    parts: { standings: ESPN_STANDINGS },
    guards: { standings: [] },
    isComplete: true,
  };
  const fromEspn = await merge(saved, [espn], fromLeague);
  assert.deepEqual(fromEspn.parts, { standings: ESPN_STANDINGS, [GAME]: FINAL });
  assert.deepEqual(fromEspn.sources, { standings: "espn", "games/1022600102": null });
  const league = await merge(saved, [{ source: "wnba", parts: {}, isComplete: true }], fromLeague);
  assert.deepEqual(league.parts, {});
  assert.deepEqual(league.sources, { standings: null, [GAME]: null, "games/1022600102": null });
  const partial = await merge(saved, [{ ...espn, isComplete: false }], fromLeague);
  assert.deepEqual(Object.keys(partial.parts), ["games/1022600102", GAME, "standings"].sort());
});

test("with no source answering, every saved part stays, and nothing saved stays nothing", async () => {
  const saved = { standings: STANDINGS, [GAME]: LIVE };
  const merged = await merge(saved, []);
  assert.deepEqual(merged, { parts: saved, sources: {}, identityGuards: [] });
  /** @type {import("../shared/worker/source-merge.js").DocumentMerge} */
  const documentMerge = { at: LATER, answers: [], rules: RULES, readParts, writeParts };
  assert.equal((await mergeDocument(documentMerge, null, null)).document, null);
  assert.deepEqual((await mergeDocument(documentMerge, saved, null)).document, saved);
});

/** @param {any} document */
function readParts(document) {
  return { ...document };
}

/**
 * @param {any} _document
 * @param {Record<string, unknown>} parts
 */
function writeParts(_document, parts) {
  return { ...parts };
}

/**
 * @param {any[]} answers
 * @returns {import("../shared/worker/source-merge.js").DocumentMerge}
 */
const describeMerge = (answers, at = LATER) => ({
  at,
  answers,
  rules: RULES,
  readParts,
  writeParts,
});

test("the jobs' stand-in store merges as the store does, keeping each part's origin", async () => {
  const docs = createDocs({ [KEY]: { standings: STANDINGS } });
  assert.equal(
    await docs.merge(
      KEY,
      describeMerge([
        { source: "espn", parts: { standings: ESPN_STANDINGS }, guards: { standings: [] } },
      ]),
    ),
    true,
  );
  assert.deepEqual(docs.stored.get(KEY), { standings: ESPN_STANDINGS });
  assert.deepEqual(await readPartOrigin(docs.provenances.get(KEY), "standings", ESPN_STANDINGS), {
    source: "espn",
    at: LATER,
  });
  assert.equal(await createDocs().merge(KEY, describeMerge([])), false);
});

/** @type {[string, any, string][]} */
const STORES = [
  ["MLB", MlbSeasonStore, "mlb"],
  ["WNBA", WnbaSeasonStore, "wnba"],
];

/** @param {any} Store */
function createStore(Store) {
  const context = createDurableObjectContext();
  const store = new Store(
    context.ctx,
    {},
    {
      fetchImpl: async () => assert.fail("Unexpected vendor request"),
    },
  );
  return { ...context, store };
}

/** @param {any} transaction @param {(key: string) => void} onPut */
const watchPuts = (transaction, onPut) => ({
  ...transaction,
  put: async (/** @type {string} */ key, /** @type {any} */ value) => {
    onPut(key);
    return transaction.put(key, value);
  },
});

const ESPN_STANDINGS_ANSWER = {
  source: "espn",
  parts: { standings: ESPN_STANDINGS },
  guards: { standings: [] },
};

for (const [league, Store, native] of STORES) {
  const leagueAnswer = (/** @type {Record<string, unknown>} */ parts) => ({
    source: native,
    parts,
  });
  const leagueRules = { ...RULES, order: listSourceOrder(native) };
  /** @param {any[]} answers */
  const describeLeagueMerge = (answers, at = LATER) => ({
    ...describeMerge(answers, at),
    rules: leagueRules,
  });

  test(`${league}: a merge saves its document and each part's origin together, out of the served paths`, async () => {
    const { store, stored } = createStore(Store);
    stored.set(KEY, { standings: STANDINGS });
    assert.equal(await store.docs.merge(KEY, describeLeagueMerge([ESPN_STANDINGS_ANSWER])), true);
    assert.deepEqual(stored.get(KEY), { standings: ESPN_STANDINGS });
    assert.deepEqual(
      await readPartOrigin(stored.get(nameProvenanceKey(KEY)), "standings", ESPN_STANDINGS),
      {
        source: "espn",
        at: LATER,
      },
    );
    const served = await store.fetch(new Request(`https://store/store/${nameProvenanceKey(KEY)}`));
    assert.equal(served.status, 404);
    const listed = await store.fetch(new Request("https://store/store/seasons"));
    assert.deepEqual(
      (await listed.json()).docs.map((/** @type {any} */ doc) => doc.id),
      ["2026"],
    );
  });

  test(`${league}: with every source failing, the saved document stays and none is made up`, async () => {
    const { store, stored } = createStore(Store);
    assert.equal(await store.docs.merge(KEY, describeLeagueMerge([])), false);
    assert.equal(stored.has(KEY), false);
    stored.set(KEY, { standings: STANDINGS });
    assert.equal(await store.docs.merge(KEY, describeLeagueMerge([])), true);
    assert.deepEqual(stored.get(KEY), { standings: STANDINGS });
    assert.equal(stored.has(nameProvenanceKey(KEY)), false);
  });

  test(`${league}: a merge whose identity guards no longer hold saves nothing`, async () => {
    const { store, stored } = createStore(Store);
    stored.set(KEY, { standings: STANDINGS });
    const stale = { ...GUARD, league: native, internalId: "1", associationToken: "stale" };
    const answer = { source: "espn", parts: { [GAME]: LIVE }, guards: { [GAME]: [stale] } };
    assert.equal(await store.docs.merge(KEY, describeLeagueMerge([answer])), false);
    assert.deepEqual(stored.get(KEY), { standings: STANDINGS });
    assert.equal(stored.has(nameProvenanceKey(KEY)), false);
  });

  test(`${league}: a merge whose identity guards hold saves the backup's part`, async () => {
    const { store, stored } = createStore(Store);
    stored.set(KEY, { standings: STANDINGS });
    await store.identities.lookup.save([
      {
        type: "game",
        vendor: "espn",
        vendorId: GUARD.vendorId,
        internalId: "1022600101",
        evidence: { method: "teams-day" },
        facts: { season: 2026 },
      },
    ]);
    const guard = await store.identities.lookup.readEligible("game", "espn", GUARD.vendorId);
    assert.ok(guard);
    const answer = { source: "espn", parts: { [GAME]: LIVE }, guards: { [GAME]: [guard] } };
    assert.equal(await store.docs.merge(KEY, describeLeagueMerge([answer])), true);
    assert.deepEqual(stored.get(KEY), { standings: STANDINGS, [GAME]: LIVE });
  });

  test(`${league}: a merge reads again when another write lands before it saves`, async () => {
    const { store, stored, ctx } = createStore(Store);
    stored.set(KEY, { standings: STANDINGS });
    const transact = ctx.storage.transaction;
    let interruptions = 1;
    ctx.storage.transaction = (callback) => {
      if (interruptions > 0) {
        interruptions -= 1;
        stored.set(KEY, { standings: STANDINGS, [GAME]: PREVIEW });
      }
      return transact(callback);
    };
    assert.equal(await store.docs.merge(KEY, describeLeagueMerge([ESPN_STANDINGS_ANSWER])), true);
    assert.deepEqual(stored.get(KEY), { standings: ESPN_STANDINGS, [GAME]: PREVIEW });
    interruptions = Infinity;
    let writes = 0;
    ctx.storage.transaction = (callback) => {
      writes += 1;
      stored.set(KEY, { standings: STANDINGS, [GAME]: { ...PREVIEW, writes } });
      return transact(callback);
    };
    assert.equal(
      await store.docs.merge(KEY, describeLeagueMerge([leagueAnswer({ standings: [] })])),
      false,
    );
    assert.deepEqual(stored.get(KEY).standings, STANDINGS);
  });

  test(`${league}: a document and its parts' origins commit together or not at all`, async () => {
    for (const failingKey of [KEY, nameProvenanceKey(KEY)]) {
      const { store, stored, ctx } = createStore(Store);
      stored.set(KEY, { standings: STANDINGS });
      const transact = ctx.storage.transaction;
      ctx.storage.transaction = (callback) =>
        transact((transaction) =>
          callback(
            watchPuts(transaction, (key) => {
              if (key === failingKey) throw new Error("Storage refused the write");
            }),
          ),
        );
      await assert.rejects(store.docs.merge(KEY, describeLeagueMerge([ESPN_STANDINGS_ANSWER])));
      assert.deepEqual(stored.get(KEY), { standings: STANDINGS });
      assert.equal(stored.has(nameProvenanceKey(KEY)), false);
    }
  });

  test(`${league}: origins are written only when they change, and leave with their parts or document`, async () => {
    const { store, stored, ctx } = createStore(Store);
    stored.set(KEY, { standings: STANDINGS });
    const puts = [];
    const transact = ctx.storage.transaction;
    ctx.storage.transaction = (callback) =>
      transact((transaction) => callback(watchPuts(transaction, (key) => puts.push(key))));
    await store.docs.merge(KEY, describeLeagueMerge([ESPN_STANDINGS_ANSWER], EARLIER));
    await store.docs.merge(KEY, describeLeagueMerge([ESPN_STANDINGS_ANSWER], LATER));
    assert.deepEqual(puts, [KEY, nameProvenanceKey(KEY)]);
    assert.equal(
      (await readPartOrigin(stored.get(nameProvenanceKey(KEY)), "standings", ESPN_STANDINGS))?.at,
      EARLIER,
    );
    await store.docs.merge(
      KEY,
      describeLeagueMerge([{ source: native, parts: {}, isComplete: true }]),
    );
    assert.equal(stored.has(nameProvenanceKey(KEY)), false);
    await store.docs.merge(KEY, describeLeagueMerge([leagueAnswer({ standings: STANDINGS })]));
    assert.equal(stored.has(nameProvenanceKey(KEY)), true);
    await store.docs.remove(KEY);
    assert.equal(stored.has(nameProvenanceKey(KEY)), false);
  });
}
