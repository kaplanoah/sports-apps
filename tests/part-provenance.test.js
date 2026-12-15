import test from "node:test";
import assert from "node:assert/strict";
import {
  nameProvenanceKey,
  readPartOrigin,
  recordPartOrigins,
} from "../shared/worker/part-provenance.js";
import { createDurableObjectContext } from "./durable-object-context.js";
import { SeasonStore as MlbSeasonStore } from "../apps/mlb/worker/src/store.js";
import { SeasonStore as WnbaSeasonStore } from "../apps/wnba/worker/src/store.js";

const EARLIER = "2026-07-01T23:00:00.000Z";
const LATER = "2026-07-02T01:30:00.000Z";
const KEY = "seasons/2026";
const STANDINGS = [{ team: "NYL", wins: 20, losses: 4 }];
const GAME = { id: "1022600101", state: "final", away: { score: 81 }, home: { score: 77 } };

test("a part keeps the time it took its value until its source or value changes", async () => {
  const first = await recordPartOrigins(
    null,
    {
      standings: { source: "wnba", value: STANDINGS },
      "games/1022600101": { source: "espn", value: GAME },
    },
    EARLIER,
  );
  const second = await recordPartOrigins(
    first,
    {
      standings: { source: "wnba", value: structuredClone(STANDINGS) },
      "games/1022600101": { source: "wnba", value: GAME },
    },
    LATER,
  );
  assert.equal(second.parts.standings.at, EARLIER);
  assert.deepEqual(second.parts["games/1022600101"].source, "wnba");
  assert.equal(second.parts["games/1022600101"].at, LATER);
  const third = await recordPartOrigins(
    second,
    { standings: { source: "wnba", value: [{ ...STANDINGS[0], wins: 21 }] } },
    LATER,
  );
  assert.equal(third.parts.standings.at, LATER);
  assert.deepEqual(third.parts["games/1022600101"], second.parts["games/1022600101"]);
});

test("a part left without a value loses its origin, and the others keep theirs", async () => {
  const recorded = await recordPartOrigins(
    null,
    { standings: { source: "wnba", value: STANDINGS }, bracket: { source: "espn", value: [] } },
    EARLIER,
  );
  const pruned = await recordPartOrigins(
    recorded,
    { bracket: { source: "espn", value: undefined } },
    LATER,
  );
  assert.deepEqual(Object.keys(pruned.parts), ["standings"]);
  assert.deepEqual(pruned.parts.standings, recorded.parts.standings);
});

test("an origin names a part's source only while the part holds the value it recorded", async () => {
  const provenance = await recordPartOrigins(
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
  const cleared = await recordPartOrigins(
    null,
    { bracket: { source: "wnba", value: null } },
    EARLIER,
  );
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

async function describeProvenance(source = "espn") {
  return recordPartOrigins(null, { standings: { source, value: STANDINGS } }, EARLIER);
}

for (const [league, Store] of STORES) {
  test(`${league}: a replacement saves its document's provenance with it, out of the served paths`, async () => {
    const { store, stored } = createStore(Store);
    const previous = { standings: [] };
    stored.set(KEY, previous);
    const provenance = await describeProvenance();
    assert.equal(
      await store.docs.replaceIfUnchanged(KEY, previous, { standings: STANDINGS }, { provenance }),
      true,
    );
    assert.deepEqual(await store.docs.readProvenance(KEY), provenance);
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
    const provenance = await describeProvenance();
    const document = { standings: STANDINGS };
    assert.equal(
      await store.docs.replaceIfUnchanged(KEY, { standings: null }, document, { provenance }),
      false,
    );
    assert.equal(
      await store.docs.replaceIfUnchanged(KEY, previous, document, {
        identityGuards: [],
        provenance,
      }),
      false,
    );
    assert.equal(
      await store.docs.replaceIfUnchanged(KEY, previous, document, {
        identityGuards: undefined,
        provenance,
      }),
      false,
    );
    await assert.rejects(
      store.docs.replaceIfUnchanged(KEY, previous, document, {
        provenance: { parts: { standings: { source: "espn", at: EARLIER, digest: "x" } } },
      }),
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
          callback({
            ...transaction,
            put: async (key, value) => {
              if (key === failingKey) throw new Error("Storage refused the write");
              return transaction.put(key, value);
            },
          }),
        );
      await assert.rejects(
        store.docs.replaceIfUnchanged(
          KEY,
          previous,
          { standings: STANDINGS },
          { provenance: await describeProvenance() },
        ),
      );
      assert.deepEqual(stored.get(KEY), previous);
      assert.equal(stored.has(nameProvenanceKey(KEY)), false);
    }
  });

  test(`${league}: provenance is written only when it changes, and leaves with its document`, async () => {
    const { store, stored, ctx } = createStore(Store);
    stored.set(KEY, { standings: STANDINGS });
    const provenance = await describeProvenance();
    const puts = [];
    const transact = ctx.storage.transaction;
    ctx.storage.transaction = (callback) =>
      transact((transaction) =>
        callback({
          ...transaction,
          put: async (key, value) => {
            puts.push(key);
            return transaction.put(key, value);
          },
        }),
      );
    const document = { standings: STANDINGS };
    assert.equal(
      await store.docs.replaceIfUnchanged(KEY, document, document, { provenance }),
      true,
    );
    assert.equal(
      await store.docs.replaceIfUnchanged(KEY, document, document, { provenance }),
      true,
    );
    assert.deepEqual(puts, [nameProvenanceKey(KEY)]);
    const corrected = await describeProvenance("wnba");
    assert.equal(
      await store.docs.replaceIfUnchanged(KEY, document, document, { provenance: corrected }),
      true,
    );
    assert.deepEqual(await store.docs.readProvenance(KEY), corrected);
    await store.docs.remove(KEY);
    assert.equal(await store.docs.readProvenance(KEY), null);
  });
}
