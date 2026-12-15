import test from "node:test";
import assert from "node:assert/strict";
import {
  describePartOrigins,
  nameProvenanceKey,
  readPartOrigin,
  recordPartOrigins,
} from "../shared/worker/part-provenance.js";
import { createDurableObjectContext } from "./durable-object-context.js";
import { createDocs } from "./job-context.js";
import { SeasonStore as MlbSeasonStore } from "../apps/mlb/worker/src/store.js";
import { SeasonStore as WnbaSeasonStore } from "../apps/wnba/worker/src/store.js";

const EARLIER = "2026-07-01T23:00:00.000Z";
const LATER = "2026-07-02T01:30:00.000Z";
const KEY = "seasons/2026";
const STANDINGS = [{ team: "NYL", wins: 20, losses: 4 }];
const GAME = { id: "1022600101", state: "final", away: { score: 81 }, home: { score: 77 } };

/**
 * @param {any} provenance
 * @param {Record<string, { source: string, value: unknown }>} parts
 * @param {string} at
 */
const record = async (provenance, parts, at) =>
  recordPartOrigins(provenance, await describePartOrigins(parts, at));

test("a write's origins hold each part's digest, whatever its key order, and null for no value", async () => {
  const described = await describePartOrigins(
    {
      standings: { source: "wnba", value: STANDINGS },
      reordered: { source: "wnba", value: [{ losses: 4, wins: 20, team: "NYL" }] },
      bracket: { source: "espn", value: undefined },
      cleared: { source: "espn", value: null },
    },
    EARLIER,
  );
  assert.equal(described.at, EARLIER);
  assert.match(described.parts.standings?.digest ?? "", /^[0-9a-f]{16}$/);
  assert.deepEqual(described.parts.reordered, described.parts.standings);
  assert.equal(described.parts.bracket, null);
  assert.notEqual(described.parts.cleared, null);
});

test("a part keeps the time it took its value until its source or value changes", async () => {
  const first = await record(
    null,
    {
      standings: { source: "wnba", value: STANDINGS },
      "games/1022600101": { source: "espn", value: GAME },
    },
    EARLIER,
  );
  const second = await record(
    first,
    {
      standings: { source: "wnba", value: structuredClone(STANDINGS) },
      "games/1022600101": { source: "wnba", value: GAME },
    },
    LATER,
  );
  assert.equal(second.parts.standings.at, EARLIER);
  assert.equal(second.parts["games/1022600101"].source, "wnba");
  assert.equal(second.parts["games/1022600101"].at, LATER);
  const third = await record(
    second,
    { standings: { source: "wnba", value: [{ ...STANDINGS[0], wins: 21 }] } },
    LATER,
  );
  assert.equal(third.parts.standings.at, LATER);
  assert.deepEqual(third.parts["games/1022600101"], second.parts["games/1022600101"]);
});

test("a part left without a value loses its origin, and the others keep theirs", async () => {
  const recorded = await record(
    null,
    { standings: { source: "wnba", value: STANDINGS }, bracket: { source: "espn", value: [] } },
    EARLIER,
  );
  const pruned = await record(recorded, { bracket: { source: "espn", value: undefined } }, LATER);
  assert.deepEqual(Object.keys(pruned.parts), ["standings"]);
  assert.deepEqual(pruned.parts.standings, recorded.parts.standings);
});

test("an origin names a part's source only while the part holds the value it recorded", async () => {
  const provenance = await record(
    null,
    { standings: { source: "espn", value: STANDINGS } },
    EARLIER,
  );
  assert.deepEqual(
    await readPartOrigin(provenance, "standings", [{ losses: 4, team: "NYL", wins: 20 }]),
    { source: "espn", at: EARLIER },
  );
  assert.equal(
    await readPartOrigin(provenance, "standings", [{ ...STANDINGS[0], wins: 21 }]),
    null,
  );
  assert.equal(await readPartOrigin(provenance, "standings", undefined), null);
  assert.equal(await readPartOrigin(provenance, "bracket", []), null);
  assert.equal(await readPartOrigin(null, "standings", STANDINGS), null);
  const cleared = await record(null, { bracket: { source: "wnba", value: null } }, EARLIER);
  assert.deepEqual(await readPartOrigin(cleared, "bracket", null), { source: "wnba", at: EARLIER });
  assert.equal(await readPartOrigin(cleared, "bracket", undefined), null);
});

const STORES = [
  ["MLB", MlbSeasonStore],
  ["WNBA", WnbaSeasonStore],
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

/** @param {string} source */
const describeStandings = (source, at = EARLIER) => ({
  at,
  parts: { standings: { source, value: STANDINGS } },
});

/** @param {any} transaction @param {(key: string) => void} onPut */
const watchPuts = (transaction, onPut) => ({
  ...transaction,
  put: async (/** @type {string} */ key, /** @type {any} */ value) => {
    onPut(key);
    return transaction.put(key, value);
  },
});

for (const [league, Store] of STORES) {
  test(`${league}: a replacement saves its document's provenance with it, out of the served paths`, async () => {
    const { store, stored } = createStore(Store);
    const previous = { standings: [] };
    stored.set(KEY, previous);
    const origins = describeStandings("espn");
    assert.equal(
      await store.docs.replaceIfUnchanged(KEY, previous, { standings: STANDINGS }, { origins }),
      true,
    );
    assert.deepEqual(
      await store.docs.readProvenance(KEY),
      await record(null, origins.parts, EARLIER),
    );
    const served = await store.fetch(new Request(`https://store/store/${nameProvenanceKey(KEY)}`));
    assert.equal(served.status, 404);
    const listed = await store.fetch(new Request("https://store/store/seasons"));
    assert.deepEqual(
      (await listed.json()).docs.map((/** @type {any} */ doc) => doc.id),
      ["2026"],
    );
  });

  test(`${league}: a replacement that fails saves neither its document nor its provenance`, async () => {
    const { store, stored } = createStore(Store);
    const previous = { standings: [] };
    stored.set(KEY, previous);
    const origins = describeStandings("espn");
    const document = { standings: STANDINGS };
    assert.equal(
      await store.docs.replaceIfUnchanged(KEY, { standings: null }, document, { origins }),
      false,
    );
    assert.equal(
      await store.docs.replaceIfUnchanged(KEY, previous, document, {
        identityGuards: [],
        origins,
      }),
      false,
    );
    assert.equal(
      await store.docs.replaceIfUnchanged(KEY, previous, document, {
        identityGuards: undefined,
        origins,
      }),
      false,
    );
    for (const invalid of [describeStandings(""), describeStandings("espn", "not a time")])
      await assert.rejects(
        store.docs.replaceIfUnchanged(KEY, previous, document, { origins: invalid }),
      );
    assert.deepEqual(stored.get(KEY), previous);
    assert.equal(await store.docs.readProvenance(KEY), null);
  });

  test(`${league}: a document and its provenance commit together or not at all`, async () => {
    for (const failingKey of [KEY, nameProvenanceKey(KEY)]) {
      const { store, stored, ctx } = createStore(Store);
      const previous = { standings: [] };
      stored.set(KEY, previous);
      const transact = ctx.storage.transaction;
      ctx.storage.transaction = (callback) =>
        transact((transaction) =>
          callback(
            watchPuts(transaction, (key) => {
              if (key === failingKey) throw new Error("Storage refused the write");
            }),
          ),
        );
      await assert.rejects(
        store.docs.replaceIfUnchanged(
          KEY,
          previous,
          { standings: STANDINGS },
          { origins: describeStandings("espn") },
        ),
      );
      assert.deepEqual(stored.get(KEY), previous);
      assert.equal(stored.has(nameProvenanceKey(KEY)), false);
    }
  });

  test(`${league}: a write's origins apply over the saved ones, so a concurrent writer's stay`, async () => {
    const { store, stored } = createStore(Store);
    const document = { standings: STANDINGS, games: [GAME] };
    stored.set(KEY, document);
    await store.docs.replaceIfUnchanged(KEY, document, document, {
      origins: describeStandings("espn"),
    });
    await store.docs.replaceIfUnchanged(KEY, document, document, {
      origins: describeStandings("wnba", LATER),
    });
    await store.docs.replaceIfUnchanged(KEY, document, document, {
      origins: { at: LATER, parts: { "games/1022600101": { source: "espn", value: GAME } } },
    });
    const provenance = await store.docs.readProvenance(KEY);
    assert.deepEqual(await readPartOrigin(provenance, "standings", STANDINGS), {
      source: "wnba",
      at: LATER,
    });
    assert.deepEqual(await readPartOrigin(provenance, "games/1022600101", GAME), {
      source: "espn",
      at: LATER,
    });
  });

  test(`${league}: a removal waits for a queued write, then takes the document and its provenance together`, async () => {
    const { store, stored, ctx } = createStore(Store);
    const document = { standings: STANDINGS };
    stored.set(KEY, document);
    let release = () => {};
    const held = new Promise((resolve) => (release = () => resolve(undefined)));
    /** @type {() => void} */
    let reachedCommit = () => {};
    const committing = new Promise((resolve) => (reachedCommit = () => resolve(undefined)));
    const transact = ctx.storage.transaction;
    ctx.storage.transaction = (callback) =>
      transact(async (transaction) => {
        const result = await callback(transaction);
        reachedCommit();
        await held;
        return result;
      });
    const replacing = store.docs.replaceIfUnchanged(KEY, document, document, {
      origins: describeStandings("espn"),
    });
    await committing;
    const removing = store.docs.remove(KEY);
    release();
    assert.equal(await replacing, true);
    await removing;
    assert.equal(stored.has(KEY), false);
    assert.equal(stored.has(nameProvenanceKey(KEY)), false);
  });

  test(`${league}: provenance is written only when it changes, and leaves with its parts or document`, async () => {
    const { store, stored, ctx } = createStore(Store);
    const document = { standings: STANDINGS };
    stored.set(KEY, document);
    const puts = [];
    const transact = ctx.storage.transaction;
    ctx.storage.transaction = (callback) =>
      transact((transaction) => callback(watchPuts(transaction, (key) => puts.push(key))));
    const replace = (/** @type {any} */ origins) =>
      store.docs.replaceIfUnchanged(KEY, document, document, { origins });
    assert.equal(await replace(describeStandings("espn")), true);
    assert.equal(await replace(describeStandings("espn", LATER)), true);
    assert.deepEqual(puts, [nameProvenanceKey(KEY)]);
    await replace({ at: LATER, parts: { standings: { source: "espn", value: undefined } } });
    assert.equal(stored.has(nameProvenanceKey(KEY)), false);
    assert.equal(await replace(describeStandings("wnba")), true);
    assert.equal(
      (await readPartOrigin(await store.docs.readProvenance(KEY), "standings", STANDINGS))?.source,
      "wnba",
    );
    await store.docs.remove(KEY);
    assert.equal(await store.docs.readProvenance(KEY), null);
  });
}

test("the jobs' stand-in documents keep provenance as the store does", async () => {
  const { store, stored } = createStore(WnbaSeasonStore);
  const document = { standings: STANDINGS };
  stored.set(KEY, document);
  const docs = createDocs({ [KEY]: document });
  const steps = [
    describeStandings("espn"),
    describeStandings("espn", LATER),
    describeStandings("wnba", LATER),
    { at: LATER, parts: { standings: { source: "espn", value: undefined } } },
  ];
  for (const origins of steps) {
    for (const replacer of [store.docs, docs])
      assert.equal(await replacer.replaceIfUnchanged(KEY, document, document, { origins }), true);
    assert.deepEqual(await docs.readProvenance(KEY), await store.docs.readProvenance(KEY));
  }
  for (const replacer of [store.docs, docs])
    await assert.rejects(
      replacer.replaceIfUnchanged(KEY, document, document, { origins: describeStandings("") }),
    );
});
