// Which source each part of a stored document took its value from, and since when, kept beside the
// document under a key the store's paths can't name, so served documents stay free of vendor
// metadata. Each origin holds a digest of the value its source gave: a write that changes the part
// without saying where it came from leaves an origin that names nothing while the part holds
// another value.
import { serializeCanonically } from "../page/compare.js";
import { hashText } from "./hash-text.js";

/** @typedef {{ parts: Record<string, { source: string, digest: string, at: string }> }} DocumentProvenance */
/** @typedef {import("./sports-schema.js").PartOriginChangesRecord} PartOriginChanges */
/** @typedef {{ source: string, at: string }} PartOrigin */

/** @param {string} key */
export const nameProvenanceKey = (key) => `provenance:${key}`;

/** @param {unknown} value */
const digestPart = (value) => hashText(serializeCanonically(value));

/**
 * Where a part's saved value came from, or null when no source is known for that value.
 * @param {DocumentProvenance | null} provenance
 * @param {string} name
 * @param {unknown} value
 * @returns {Promise<PartOrigin | null>}
 */
export async function readPartOrigin(provenance, name, value) {
  const origin = provenance?.parts[name];
  if (!origin || value === undefined || origin.digest !== (await digestPart(value))) return null;
  return { source: origin.source, at: origin.at };
}

/**
 * The origins a write gives the parts it sets, each part's value reduced to its digest, and a part
 * whose value is undefined to null.
 * @param {Record<string, { source: string, value: unknown }>} parts
 * @param {string} at
 * @returns {Promise<PartOriginChanges>}
 */
export async function describePartOrigins(parts, at) {
  const described = await Promise.all(
    Object.entries(parts).map(async ([name, { source, value }]) => [
      name,
      value === undefined ? null : { source, digest: await digestPart(value) },
    ]),
  );
  return { at, parts: Object.fromEntries(described) };
}

/**
 * The provenance once a write's origins apply over the saved one. A part whose source and value
 * are unchanged keeps the time it first took them; a part set to undefined loses its origin.
 * @param {DocumentProvenance | null} provenance
 * @param {PartOriginChanges} changes
 * @returns {DocumentProvenance}
 */
export function recordPartOrigins(provenance, { at, parts }) {
  const recorded = { ...provenance?.parts };
  for (const [name, origin] of Object.entries(parts)) {
    const kept = recorded[name];
    if (!origin) delete recorded[name];
    else if (kept?.source !== origin.source || kept.digest !== origin.digest)
      recorded[name] = { ...origin, at };
  }
  return { parts: recorded };
}
