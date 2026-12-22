import { sortKeysDeeply } from "./json-shape.js";

// The store hands documents back with their keys sorted, so key order must not count as a change.
export const serializeCanonically = (value) => JSON.stringify(sortKeysDeeply(value) ?? null);

export const isSameJson = (first, second) =>
  serializeCanonically(first) === serializeCanonically(second);
