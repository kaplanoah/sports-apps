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
 * The origins a write gives the parts it sets: each part's source with its saved value's digest,
 * and null for a part it took away.
 * @param {Record<string, unknown>} parts the parts as the write saves them
 * @param {Record<string, string | null>} sources the source of each part the write sets
 * @param {string} at
 * @returns {Promise<PartOriginChanges>}
 */
export async function describePartOrigins(parts, sources, at) {
  const described = await Promise.all(
    Object.entries(sources).map(async ([name, source]) => [
      name,
      source === null || parts[name] === undefined
        ? null
        : { source, digest: await digestPart(parts[name]) },
    ]),
  );
  return { at, parts: Object.fromEntries(described) };
}

/**
 * The provenance of a document whose parts were renamed: each origin moves to its part's new name,
 * kept only while it still names the value it named before the rename, with the digest of that
 * value as the renamed document holds it.
 * @param {DocumentProvenance} provenance
 * @param {{ from: Record<string, unknown>, to: Record<string, unknown>, renamePart: (name: string) => string }} rename
 *   the document's parts before and after the rename, and each part's new name
 * @returns {Promise<DocumentProvenance>}
 */
export async function renamePartOrigins(provenance, { from, to, renamePart }) {
  /** @type {DocumentProvenance["parts"]} */
  const parts = {};
  for (const [name, origin] of Object.entries(provenance.parts)) {
    if (!(await readPartOrigin(provenance, name, from[name]))) continue;
    const renamed = renamePart(name);
    if (to[renamed] === undefined) continue;
    parts[renamed] = { ...origin, digest: await digestPart(to[renamed]) };
  }
  return { parts };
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
