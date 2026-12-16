import test from "node:test";
import assert from "node:assert/strict";
import {
  describePartOrigins,
  nameProvenanceKey,
  readPartOrigin,
  recordPartOrigins,
} from "../shared/worker/part-provenance.js";
import { ESPN_VENDOR } from "../shared/worker/espn-adapter.js";
import { listSourceOrder, mergeDocument, mergeSourceParts } from "../shared/worker/source-merge.js";
import { createDurableObjectContext } from "./durable-object-context.js";
import { createDocs } from "./job-context.js";
import { createSeasonStore } from "../shared/worker/season-store.js";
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
const GUARD = {
  type: "game",
  vendor: ESPN_VENDOR,
  vendorId: "401700101",
  internalId: "1022600101",
};
const OTHER_GUARD = {
  type: "game",
  vendor: ESPN_VENDOR,
  vendorId: "401700102",
  internalId: "1022600102",
};
const BALLDONTLIE_GUARD = {
  type: "game",
  vendor: "balldontlie",
  vendorId: "9001",
  internalId: "1022600101",
};

const PROGRESS = { pre: 0, live: 1, final: 2 };

/** @type {import("../shared/worker/source-merge.js").MergeRules} */
const RULES = {
  order: listSourceOrder("wnba"),
  readProgress: (name, value) =>
    name.startsWith("games/") ? PROGRESS[/** @type {any} */ (value).state] : 0,
  isSettled: (name, value) =>
    name.startsWith("games/") && /** @type {any} */ (value).state === "final",
  listPartEntities: (name) =>
    name.startsWith("games/") ? [{ type: "game", id: name.slice("games/".length) }] : [],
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
 * @param {string} [at]
 */
const merge = (saved, answers, provenance = null, at = LATER) =>
  mergeSourceParts({ saved, provenance, answers, at, rules: RULES });

test("the league's own answer ranks first, then ESPN's, then Balldontlie's", () => {
  assert.deepEqual(listSourceOrder("wnba"), ["wnba", ESPN_VENDOR, "balldontlie"]);
  assert.deepEqual(listSourceOrder("mlb"), ["mlb", ESPN_VENDOR, "balldontlie"]);
});

test("a league whose own source is ESPN ranks it once", () => {
  assert.deepEqual(listSourceOrder(ESPN_VENDOR), [ESPN_VENDOR, "balldontlie"]);
});

test("each part takes the highest-ranked fresh answer, which outranks the saved part", async () => {
  const merged = await merge({ standings: STANDINGS, [GAME]: PREVIEW }, [
    {
      source: "balldontlie",
      parts: { [GAME]: { ...LIVE, home: { score: 1 } } },
      guards: { [GAME]: [BALLDONTLIE_GUARD] },
    },
    {
      source: ESPN_VENDOR,
      parts: { standings: ESPN_STANDINGS, [GAME]: LIVE },
      guards: { standings: [], [GAME]: [GUARD] },
    },
    { source: "wnba", parts: { standings: STANDINGS } },
  ]);
  assert.deepEqual(merged.parts, { standings: STANDINGS, [GAME]: LIVE });
  assert.deepEqual(merged.sources, { standings: "wnba", [GAME]: ESPN_VENDOR });
  assert.deepEqual(merged.guards, { [GAME]: [GUARD] });
});

test("a backup's answer counts for a part only with its identity guards, and a source off the list never", async () => {
  const saved = { standings: STANDINGS, [GAME]: PREVIEW };
  const unguarded = await merge(saved, [
    {
      source: ESPN_VENDOR,
      parts: { standings: ESPN_STANDINGS, [GAME]: LIVE },
      guards: { standings: [] },
    },
    { source: "unknown", parts: { [GAME]: FINAL }, guards: { [GAME]: [GUARD] } },
  ]);
  assert.deepEqual(unguarded.parts, { standings: ESPN_STANDINGS, [GAME]: PREVIEW });
  assert.deepEqual(unguarded.sources, { standings: ESPN_VENDOR });
});

test("a backup's guards vouch for a part only by naming each game it names, and no other", async () => {
  const saved = { [GAME]: PREVIEW };
  for (const guards of [
    [],
    [OTHER_GUARD],
    [GUARD, OTHER_GUARD],
    [{ ...GUARD, type: "player" }],
    [BALLDONTLIE_GUARD],
    [GUARD, BALLDONTLIE_GUARD],
  ]) {
    const merged = await merge(saved, [
      { source: ESPN_VENDOR, parts: { [GAME]: LIVE }, guards: { [GAME]: guards } },
    ]);
    assert.deepEqual(merged.parts, saved, JSON.stringify(guards));
  }
  const vouched = await merge(saved, [
    { source: ESPN_VENDOR, parts: { [GAME]: LIVE }, guards: { [GAME]: [GUARD] } },
  ]);
  assert.deepEqual(vouched.parts, { [GAME]: LIVE });
});

test("a part never goes back, and the next source that doesn't take it back answers", async () => {
  const merged = await merge({ [GAME]: LIVE }, [
    { source: "wnba", parts: { [GAME]: PREVIEW } },
    { source: ESPN_VENDOR, parts: { [GAME]: FINAL }, guards: { [GAME]: [GUARD] } },
  ]);
  assert.deepEqual(merged.parts, { [GAME]: FINAL });
  assert.deepEqual(merged.sources, { [GAME]: ESPN_VENDOR });
  const kept = await merge({ [GAME]: LIVE }, [{ source: "wnba", parts: { [GAME]: PREVIEW } }]);
  assert.deepEqual(kept.parts, { [GAME]: LIVE });
  assert.deepEqual(kept.sources, {});
});

test("a settled part changes only by a source ranked at least as high as the one that gave it", async () => {
  const fromLeague = await recordOrigins({ [GAME]: FINAL }, { [GAME]: "wnba" });
  const espnCorrection = {
    source: ESPN_VENDOR,
    parts: { [GAME]: CORRECTED },
    guards: { [GAME]: [GUARD] },
  };
  const kept = await merge({ [GAME]: FINAL }, [espnCorrection], fromLeague);
  assert.deepEqual(kept.parts, { [GAME]: FINAL });
  assert.deepEqual(kept.guards, {});
  const unknown = await merge({ [GAME]: FINAL }, [espnCorrection]);
  assert.deepEqual(unknown.parts, { [GAME]: FINAL });
  const leagueCorrection = await merge(
    { [GAME]: FINAL },
    [{ source: "wnba", parts: { [GAME]: CORRECTED } }],
    fromLeague,
  );
  assert.deepEqual(leagueCorrection.parts, { [GAME]: CORRECTED });
  const fromEspn = await recordOrigins({ [GAME]: FINAL }, { [GAME]: ESPN_VENDOR });
  const selfCorrection = await merge({ [GAME]: FINAL }, [espnCorrection], fromEspn);
  assert.deepEqual(selfCorrection.parts, { [GAME]: CORRECTED });
  assert.deepEqual(selfCorrection.sources, { [GAME]: ESPN_VENDOR });
  const balldontlie = await merge(
    { [GAME]: FINAL },
    [
      {
        source: "balldontlie",
        parts: { [GAME]: { ...CORRECTED } },
        guards: { [GAME]: [BALLDONTLIE_GUARD] },
      },
    ],
    fromEspn,
  );
  assert.deepEqual(balldontlie.parts, { [GAME]: FINAL });
  const fromRetired = await recordOrigins({ [GAME]: FINAL }, { [GAME]: "retired" });
  const overRetired = await merge(
    { [GAME]: FINAL },
    [
      {
        source: "balldontlie",
        parts: { [GAME]: CORRECTED },
        guards: { [GAME]: [BALLDONTLIE_GUARD] },
      },
    ],
    fromRetired,
  );
  assert.deepEqual(overRetired.parts, { [GAME]: CORRECTED });
});

test("a lower source agreeing with a part leaves the part's origin to the higher source that gave it", async () => {
  const fromLeague = await recordOrigins({ [GAME]: FINAL }, { [GAME]: "wnba" });
  const espn = { source: ESPN_VENDOR, parts: { [GAME]: FINAL }, guards: { [GAME]: [GUARD] } };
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
  assert.deepEqual(agreeing, { parts: { [GAME]: LIVE }, sources: {}, guards: {} });
  const fromEspn = await recordOrigins({ [GAME]: LIVE }, { [GAME]: ESPN_VENDOR });
  assert.deepEqual(
    (await merge({ [GAME]: LIVE }, [{ ...espn, parts: { [GAME]: LIVE } }], fromEspn)).sources,
    {
      [GAME]: ESPN_VENDOR,
    },
  );
});

test("each part keeps the guards its source vouched with, a confirmation's too", async () => {
  const merged = await merge({}, [
    {
      source: ESPN_VENDOR,
      parts: { [GAME]: LIVE, "games/1022600102": PREVIEW, standings: ESPN_STANDINGS },
      guards: {
        [GAME]: [GUARD],
        "games/1022600102": [OTHER_GUARD],
        standings: [],
      },
    },
  ]);
  assert.deepEqual(merged.guards, {
    [GAME]: [GUARD],
    "games/1022600102": [OTHER_GUARD],
  });
  const fromEspn = await recordOrigins({ [GAME]: LIVE }, { [GAME]: ESPN_VENDOR });
  const confirmed = await merge(
    { [GAME]: LIVE },
    [{ source: ESPN_VENDOR, parts: { [GAME]: LIVE }, guards: { [GAME]: [GUARD] } }],
    fromEspn,
  );
  assert.deepEqual(confirmed.guards, { [GAME]: [GUARD] });
});

test("a refused answer for one part leaves that part to the next source, and the others as they are", async () => {
  const saved = { standings: STANDINGS, [GAME]: PREVIEW };
  /** @type {any[]} */
  const answers = [
    { source: "wnba", parts: { standings: STANDINGS } },
    {
      source: ESPN_VENDOR,
      parts: { [GAME]: FINAL, "games/1022600102": PREVIEW },
      guards: { [GAME]: [GUARD], "games/1022600102": [OTHER_GUARD] },
    },
    { source: "balldontlie", parts: { [GAME]: LIVE }, guards: { [GAME]: [BALLDONTLIE_GUARD] } },
  ];
  const merged = await mergeSourceParts({
    saved,
    provenance: null,
    answers,
    at: LATER,
    rules: RULES,
    refused: [{ name: GAME, source: ESPN_VENDOR }],
  });
  assert.deepEqual(merged.parts, {
    standings: STANDINGS,
    [GAME]: LIVE,
    "games/1022600102": PREVIEW,
  });
  assert.deepEqual(merged.sources, {
    standings: "wnba",
    [GAME]: "balldontlie",
    "games/1022600102": ESPN_VENDOR,
  });
  const bothRefused = await mergeSourceParts({
    saved,
    provenance: null,
    answers,
    at: LATER,
    rules: RULES,
    refused: [
      { name: GAME, source: ESPN_VENDOR },
      { name: GAME, source: "balldontlie" },
    ],
  });
  assert.deepEqual(bothRefused.parts[GAME], PREVIEW);
  assert.equal(bothRefused.sources[GAME], undefined);
});

test("only the league's complete answer takes away the parts it leaves out, and not a settled part from above it", async () => {
  const saved = { standings: STANDINGS, [GAME]: FINAL, "games/1022600102": PREVIEW };
  const fromLeague = await recordOrigins(saved, { [GAME]: "wnba" });
  const espn = {
    source: ESPN_VENDOR,
    parts: { standings: ESPN_STANDINGS },
    guards: { standings: [] },
    isCompleteFor: () => true,
  };
  const fromEspn = await merge(saved, [espn], fromLeague);
  assert.deepEqual(fromEspn.parts, { ...saved, standings: ESPN_STANDINGS });
  assert.deepEqual(fromEspn.sources, { standings: ESPN_VENDOR });
  const league = await merge(
    saved,
    [{ source: "wnba", parts: {}, isCompleteFor: () => true }],
    fromLeague,
  );
  assert.deepEqual(league.parts, {});
  assert.deepEqual(league.sources, { standings: null, [GAME]: null, "games/1022600102": null });
  const fromBackup = await recordOrigins(saved, { [GAME]: ESPN_VENDOR });
  const overBackup = await merge(
    saved,
    [{ source: "wnba", parts: { standings: STANDINGS }, isCompleteFor: () => true }],
    fromBackup,
  );
  assert.deepEqual(overBackup.parts, { standings: STANDINGS });
  const partial = await merge(
    saved,
    [{ source: "wnba", parts: { standings: STANDINGS } }],
    fromLeague,
  );
  assert.deepEqual(Object.keys(partial.parts), ["games/1022600102", GAME, "standings"].sort());
});

test("the league's answer complete for its games alone takes away only the games it leaves out", async () => {
  const saved = { standings: STANDINGS, [GAME]: FINAL, "games/1022600102": PREVIEW };
  const fromLeague = await recordOrigins(saved, { [GAME]: "wnba" });
  const gamesOnly = await merge(
    saved,
    [
      {
        source: "wnba",
        parts: { [GAME]: FINAL },
        isCompleteFor: (/** @type {string} */ name) => name.startsWith("games/"),
      },
    ],
    fromLeague,
  );
  assert.deepEqual(gamesOnly.parts, { standings: STANDINGS, [GAME]: FINAL });
  assert.deepEqual(gamesOnly.sources, { [GAME]: "wnba", "games/1022600102": null });
});

test("a fresh value compares with the saved part as the store would save it, and keeps what the store prepares from", async () => {
  const saved = { [GAME]: { ...LIVE, season: 2026 } };
  const fromLeague = await recordOrigins(saved, { [GAME]: "wnba" });
  const espnIdentity = { id: "4433", facts: { name: "A. Player" } };
  const prepare = (/** @type {any} */ document) =>
    Object.fromEntries(
      Object.entries(document).map(([name, part]) => {
        const { espnIdentity: _identity, ...rest } = /** @type {any} */ (part);
        return [name, { ...rest, season: 2026 }];
      }),
    );
  const answer = {
    source: ESPN_VENDOR,
    parts: { [GAME]: { ...LIVE, espnIdentity } },
    guards: { [GAME]: [GUARD] },
  };
  const merged = await mergeDocument(describeMerge([answer]), saved, fromLeague, { prepare });
  assert.deepEqual(merged.sources, {});
  assert.deepEqual(merged.document, { [GAME]: { ...LIVE, espnIdentity } });
  const unprepared = await mergeDocument(describeMerge([answer]), saved, fromLeague);
  assert.deepEqual(unprepared.sources, { [GAME]: ESPN_VENDOR });
});

test("an answer read before a saved part took its value neither changes nor removes it", async () => {
  const newer = { ...LIVE, away: { score: 50 }, home: { score: 48 } };
  const saved = { [GAME]: newer, standings: ESPN_STANDINGS };
  const provenance = await recordOrigins(
    saved,
    { [GAME]: ESPN_VENDOR, standings: ESPN_VENDOR },
    LATER,
  );
  const older = await merge(
    saved,
    [
      { source: "wnba", parts: {}, isCompleteFor: () => true },
      { source: ESPN_VENDOR, parts: { [GAME]: LIVE }, guards: { [GAME]: [GUARD] } },
    ],
    provenance,
    EARLIER,
  );
  assert.deepEqual(older, { parts: saved, sources: {}, guards: {} });
  const sameTime = await merge(
    saved,
    [{ source: ESPN_VENDOR, parts: { [GAME]: LIVE }, guards: { [GAME]: [GUARD] } }],
    provenance,
    LATER,
  );
  assert.deepEqual(sameTime.parts[GAME], LIVE);
});

test("with no source answering, every saved part stays, and nothing saved stays nothing", async () => {
  const saved = { standings: STANDINGS, [GAME]: LIVE };
  const merged = await merge(saved, []);
  assert.deepEqual(merged, { parts: saved, sources: {}, guards: {} });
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
        { source: ESPN_VENDOR, parts: { standings: ESPN_STANDINGS }, guards: { standings: [] } },
      ]),
    ),
    true,
  );
  assert.deepEqual(docs.stored.get(KEY), { standings: ESPN_STANDINGS });
  assert.deepEqual(await readPartOrigin(docs.provenances.get(KEY), "standings", ESPN_STANDINGS), {
    source: ESPN_VENDOR,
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

/** @param {any} store */
async function registerEspnGame(store) {
  await store.identities.lookup.save([
    {
      type: "game",
      vendor: ESPN_VENDOR,
      vendorId: GUARD.vendorId,
      internalId: "1022600101",
      evidence: { method: "teams-day" },
      facts: { season: 2026 },
    },
  ]);
  const guard = await store.identities.lookup.readEligible("game", ESPN_VENDOR, GUARD.vendorId);
  assert.ok(guard);
  return guard;
}

const ESPN_STANDINGS_ANSWER = {
  source: ESPN_VENDOR,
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
        source: ESPN_VENDOR,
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

  test(`${league}: a part whose identity guards no longer hold is left out, and the rest saves`, async () => {
    const { store, stored } = createStore(Store);
    stored.set(KEY, { standings: STANDINGS });
    const stale = { ...GUARD, league: native, associationToken: "stale" };
    const answers = [
      leagueAnswer({ standings: ESPN_STANDINGS }),
      { source: ESPN_VENDOR, parts: { [GAME]: LIVE }, guards: { [GAME]: [stale] } },
    ];
    assert.equal(await store.docs.merge(KEY, describeLeagueMerge(answers)), true);
    assert.deepEqual(stored.get(KEY), { standings: ESPN_STANDINGS });
    const provenance = stored.get(nameProvenanceKey(KEY));
    assert.deepEqual(Object.keys(provenance.parts), ["standings"]);
    assert.equal(
      await store.docs.merge(KEY, describeLeagueMerge([answers[1]])),
      true,
      "a merge left with only the saved parts still saves them",
    );
    assert.deepEqual(stored.get(KEY), { standings: ESPN_STANDINGS });
  });

  test(`${league}: a guard revoked after the merge prepares refuses its part inside the commit`, async () => {
    const { store, stored } = createStore(Store);
    stored.set(KEY, { standings: STANDINGS });
    const guard = await registerEspnGame(store);
    const validate = store.identities.lookup.validateGuards;
    let checks = 0;
    store.identities.lookup.validateGuards = async (
      /** @type {any} */ reader,
      /** @type {any[]} */ guards,
    ) => {
      checks += 1;
      return checks === 1 && validate(reader, guards);
    };
    const answers = [
      leagueAnswer({ standings: ESPN_STANDINGS }),
      { source: ESPN_VENDOR, parts: { [GAME]: LIVE }, guards: { [GAME]: [guard] } },
    ];
    assert.equal(await store.docs.merge(KEY, describeLeagueMerge(answers)), true);
    assert.equal(checks, 2);
    assert.deepEqual(stored.get(KEY), { standings: ESPN_STANDINGS });
  });

  test(`${league}: a backup agreeing with a part as the store saves it leaves the part's origin`, async () => {
    const { store, stored } = createStore(Store);
    const raw = { id: "1022600101", state: "live", start: LATER };
    const saved = { [GAME]: store.identities.addDocumentFacts(KEY, { [GAME]: raw })[GAME] };
    assert.notDeepEqual(saved[GAME], raw);
    stored.set(KEY, saved);
    stored.set(nameProvenanceKey(KEY), await recordOrigins(saved, { [GAME]: native }));
    const guard = await registerEspnGame(store);
    const answer = {
      source: ESPN_VENDOR,
      parts: { [GAME]: { ...raw, espnIdentity: { id: "4433", facts: {} } } },
      guards: { [GAME]: [guard] },
    };
    assert.equal(await store.docs.merge(KEY, describeLeagueMerge([answer])), true);
    assert.deepEqual(stored.get(KEY), saved);
    const origin = await readPartOrigin(stored.get(nameProvenanceKey(KEY)), GAME, saved[GAME]);
    assert.equal(origin?.source, native);
  });

  test(`${league}: a merge's origins are checked before it commits`, async () => {
    const { store, stored } = createStore(Store);
    stored.set(KEY, { standings: STANDINGS });
    await assert.rejects(
      store.docs.merge(KEY, describeLeagueMerge([ESPN_STANDINGS_ANSWER], "not a time")),
    );
    assert.deepEqual(stored.get(KEY), { standings: STANDINGS });
    assert.equal(stored.has(nameProvenanceKey(KEY)), false);
  });

  test(`${league}: a removal waits for a queued merge, then takes the document and its origins together`, async () => {
    const { store, stored, ctx } = createStore(Store);
    stored.set(KEY, { standings: STANDINGS });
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
    const merging = store.docs.merge(KEY, describeLeagueMerge([ESPN_STANDINGS_ANSWER]));
    await committing;
    const removing = store.docs.remove(KEY);
    release();
    assert.equal(await merging, true);
    await removing;
    assert.equal(stored.has(KEY), false);
    assert.equal(stored.has(nameProvenanceKey(KEY)), false);
  });

  test(`${league}: a merge whose identity guards hold saves the backup's part`, async () => {
    const { store, stored } = createStore(Store);
    stored.set(KEY, { standings: STANDINGS });
    const guard = await registerEspnGame(store);
    const answer = { source: ESPN_VENDOR, parts: { [GAME]: LIVE }, guards: { [GAME]: [guard] } };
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
    assert.equal(writes, 3);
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
      describeLeagueMerge([{ source: native, parts: {}, isCompleteFor: () => true }]),
    );
    assert.equal(stored.has(nameProvenanceKey(KEY)), false);
    await store.docs.merge(KEY, describeLeagueMerge([leagueAnswer({ standings: STANDINGS })]));
    assert.equal(stored.has(nameProvenanceKey(KEY)), true);
    await store.docs.remove(KEY);
    assert.equal(stored.has(nameProvenanceKey(KEY)), false);
  });
}

test("a store without identities merges as one with them, refusing every guarded part", async () => {
  const Store = createSeasonStore({
    createLoadSnapshot: () => async () => ({ season: 2026 }),
    loadCurrentSnapshot: async () => ({ season: 2026 }),
    readUpdates: async () => null,
    saveSnapshot: async () => {},
    describeSnapshotStatus: () => ({}),
    choosePollDelay: () => 60_000,
    listNotifications: () => [],
  });
  const { store, stored } = createStore(Store);
  stored.set(KEY, { standings: STANDINGS });
  const answers = [
    ESPN_STANDINGS_ANSWER,
    { source: ESPN_VENDOR, parts: { [GAME]: LIVE }, guards: { [GAME]: [GUARD] } },
  ];
  assert.equal(await store.docs.merge(KEY, describeMerge(answers)), true);
  assert.deepEqual(stored.get(KEY), { standings: ESPN_STANDINGS });
  assert.deepEqual(
    await readPartOrigin(stored.get(nameProvenanceKey(KEY)), "standings", ESPN_STANDINGS),
    { source: ESPN_VENDOR, at: LATER },
  );
});

test("the jobs' stand-in merges as the store does, step by step", async () => {
  const { store, stored } = createStore(WnbaSeasonStore);
  const document = { standings: STANDINGS };
  stored.set(KEY, document);
  const docs = createDocs({ [KEY]: document });
  const steps = [
    describeMerge([ESPN_STANDINGS_ANSWER], EARLIER),
    describeMerge([ESPN_STANDINGS_ANSWER], LATER),
    describeMerge([{ source: "wnba", parts: { standings: STANDINGS } }], LATER),
    describeMerge([{ source: "wnba", parts: {}, isCompleteFor: () => true }], LATER),
  ];
  for (const step of steps) {
    for (const merger of [store.docs, docs]) assert.equal(await merger.merge(KEY, step), true);
    assert.deepEqual(docs.stored.get(KEY), stored.get(KEY));
    assert.deepEqual(docs.provenances.get(KEY), stored.get(nameProvenanceKey(KEY)));
  }
  const beforeMerge = structuredClone(docs.stored.get(KEY));
  assert.deepEqual(beforeMerge, stored.get(KEY));
  for (const merger of [store.docs, docs]) {
    const merged = merger.merge(KEY, describeMerge([ESPN_STANDINGS_ANSWER], LATER));
    assert.equal(await merger.replaceIfUnchanged(KEY, beforeMerge, { standings: [] }), false);
    await merged;
    const updated = merger.update(KEY, () => document);
    await merger.remove(KEY);
    await updated;
  }
  assert.equal(stored.get(KEY), undefined);
  assert.equal(docs.stored.get(KEY), undefined);
  for (const merger of [store.docs, docs])
    await assert.rejects(merger.merge(KEY, describeMerge([ESPN_STANDINGS_ANSWER], "not a time")));
});
