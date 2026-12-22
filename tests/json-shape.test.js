import test from "node:test";
import assert from "node:assert/strict";
import { isSameJson, serializeCanonically } from "../shared/page/compare.js";
import { isPlainObject, sortKeysDeeply } from "../shared/page/json-shape.js";

test("only a non-null, non-array object is a plain object", () => {
  assert.equal(isPlainObject({}), true);
  assert.equal(isPlainObject({ year: 2026 }), true);
  for (const other of [null, undefined, [], [1], "text", 7, true]) {
    assert.equal(isPlainObject(other), false);
  }
});

test("keys sort at every depth, inside arrays too, and arrays keep their order", () => {
  const sorted = sortKeysDeeply({ b: [{ z: 1, a: 2 }, 3], a: { y: 1, x: 2 } });

  assert.equal(JSON.stringify(sorted), '{"a":{"x":2,"y":1},"b":[{"a":2,"z":1},3]}');
});

test("sorting leaves primitives and null as they are", () => {
  for (const value of [null, 3, "text", false]) assert.equal(sortKeysDeeply(value), value);
  assert.equal(sortKeysDeeply(undefined), undefined);
});

test("sorting keeps undefined properties, which only serializing drops", () => {
  const sorted = /** @type {Record<string, unknown>} */ (sortKeysDeeply({ b: undefined, a: 1 }));

  assert.deepEqual(Object.keys(sorted), ["a", "b"]);
});

test("documents with the same content in another key order serialize alike", () => {
  const first = { teams: [{ id: 1, name: "A" }], year: 2026 };
  const second = { year: 2026, teams: [{ name: "A", id: 1 }] };

  assert.equal(serializeCanonically(first), serializeCanonically(second));
  assert.equal(isSameJson(first, second), true);
  assert.equal(isSameJson(first, { ...second, year: 2027 }), false);
});

test("serializing skips undefined properties and writes undefined entries and values as null", () => {
  assert.equal(serializeCanonically({ b: undefined, a: [undefined, 1] }), '{"a":[null,1]}');
  assert.equal(serializeCanonically(undefined), "null");
  assert.equal(serializeCanonically(null), "null");
  assert.equal(serializeCanonically("x"), '"x"');
});
