// What counts as an object in parsed JSON, and the one order a document's keys are written in.

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
export const isPlainObject = (value) =>
  !!value && typeof value === "object" && !Array.isArray(value);

/**
 * The value with every object's keys sorted, however deep, and its arrays kept in order.
 * @template T
 * @param {T} value
 * @returns {T}
 */
export function sortKeysDeeply(value) {
  if (Array.isArray(value)) return /** @type {T} */ (value.map(sortKeysDeeply));
  if (!isPlainObject(value)) return value;
  return /** @type {T} */ (
    Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, sortKeysDeeply(value[key])]),
    )
  );
}
