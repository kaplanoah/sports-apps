// Which source each part of a stored document took its value from, and since when, kept beside the
// document under a key the store's paths can't name, so served documents stay free of vendor
// metadata. Each origin holds a digest of the value it named: a write that changed the part
// without saying where it came from leaves an origin that no longer matches, and so names nothing.
import { serializeCanonically } from "../page/compare.js";
import { hashText } from "./hash-text.js";

/** @typedef {import("./sports-schema.js").DocumentProvenanceRecord} DocumentProvenance */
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
 * The provenance once each named part takes its value from its source. A part whose source and
 * value are unchanged keeps the time it took them; a part whose value is undefined loses its origin.
 * @param {DocumentProvenance | null} provenance
 * @param {Record<string, { source: string, value: unknown }>} parts
 * @param {string} at
 * @returns {Promise<DocumentProvenance>}
 */
export async function recordPartOrigins(provenance, parts, at) {
  const recorded = { ...provenance?.parts };
  for (const [name, { source, value }] of Object.entries(parts)) {
    if (value === undefined) {
      delete recorded[name];
      continue;
    }
    const digest = await digestPart(value);
    const kept = recorded[name];
    const isUnchanged = kept?.source === source && kept.digest === digest;
    recorded[name] = isUnchanged ? kept : { source, at, digest };
  }
  return { parts: recorded };
}
