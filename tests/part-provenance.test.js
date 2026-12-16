import test from "node:test";
import assert from "node:assert/strict";
import {
  describePartOrigins,
  readPartOrigin,
  recordPartOrigins,
} from "../shared/worker/part-provenance.js";

const EARLIER = "2026-07-01T23:00:00.000Z";
const LATER = "2026-07-02T01:30:00.000Z";
const STANDINGS = [{ team: "NYL", wins: 20, losses: 4 }];
const GAME = { id: "1022600101", state: "final", away: { score: 81 }, home: { score: 77 } };

/**
 * @param {any} provenance
 * @param {Record<string, { source: string, value: unknown }>} parts
 * @param {string} at
 */
const record = async (provenance, parts, at) =>
  recordPartOrigins(
    provenance,
    await describePartOrigins(
      Object.fromEntries(Object.entries(parts).map(([name, part]) => [name, part.value])),
      Object.fromEntries(Object.entries(parts).map(([name, part]) => [name, part.source])),
      at,
    ),
  );

test("a write's origins hold each named part's digest, whatever its key order, and null for no value", async () => {
  const described = await describePartOrigins(
    {
      standings: STANDINGS,
      reordered: [{ losses: 4, wins: 20, team: "NYL" }],
      cleared: null,
      taken: [],
      unnamed: [],
    },
    { standings: "wnba", reordered: "wnba", bracket: "espn", cleared: "espn", taken: null },
    EARLIER,
  );
  assert.equal(described.at, EARLIER);
  assert.match(described.parts.standings?.digest ?? "", /^[0-9a-f]{16}$/);
  assert.deepEqual(described.parts.reordered, described.parts.standings);
  assert.equal(described.parts.bracket, null);
  assert.notEqual(described.parts.cleared, null);
  assert.equal(described.parts.taken, null);
  assert.deepEqual(Object.keys(described.parts).sort(), [
    "bracket",
    "cleared",
    "reordered",
    "standings",
    "taken",
  ]);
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
