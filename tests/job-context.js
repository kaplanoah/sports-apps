// Stand-ins for what the store hands a league's job (`JobContext` in shared/worker/season-store.js):
// its documents and its own storage. Each copies what goes in and comes out, as the store does.
import { isSameJson } from "../shared/page/compare.js";
import { describePartOrigins, recordPartOrigins } from "../shared/worker/part-provenance.js";
import { mergeDocument } from "../shared/worker/source-merge.js";
import { PartOriginChanges, validateSportsData } from "../shared/worker/sports-schema.js";

/**
 * A job's own storage, starting with `initial`.
 * @param {Record<string, any>} [initial]
 */
export function createJobStorage(initial = {}) {
  const stored = new Map(Object.entries(initial));
  return {
    stored,
    get: async (/** @type {string} */ key) => structuredClone(stored.get(key)),
    put: async (/** @type {string} */ key, /** @type {any} */ value) => {
      stored.set(key, structuredClone(value));
    },
    delete: async (/** @type {string} */ key) => stored.delete(key),
    list: async (/** @type {string} */ prefix) =>
      new Map([...stored].filter(([key]) => key.startsWith(prefix))),
  };
}

/**
 * The store's documents, starting with `initial`, keeping the key of each write and removal and the
 * collection of each list in order, and each merged document's provenance.
 * @param {Record<string, any>} [initial]
 */
export function createDocs(initial = {}) {
  const stored = new Map(Object.entries(initial));
  const provenances = new Map();
  /** @type {string[]} */
  const writes = [];
  /** @type {string[]} */
  const removals = [];
  /** @type {string[]} */
  const lists = [];
  /**
   * @param {string} key
   * @param {any} doc
   */
  const save = (key, doc) => {
    writes.push(key);
    stored.set(key, structuredClone(doc));
  };
  /**
   * @param {string} key
   * @param {any} changes
   */
  const saveOrigins = (key, changes) => {
    const provenance = recordPartOrigins(provenances.get(key) ?? null, changes);
    if (Object.keys(provenance.parts).length) provenances.set(key, provenance);
    else provenances.delete(key);
  };
  let updating = Promise.resolve();
  const queueChange = (/** @type {() => any} */ step) => {
    const run = updating.then(step);
    updating = run.catch(() => {});
    return run;
  };
  return {
    stored,
    provenances,
    writes,
    removals,
    lists,
    read: async (/** @type {string} */ key) => structuredClone(stored.get(key)) ?? null,
    list: async (/** @type {string} */ collection) => {
      lists.push(collection);
      return [...stored]
        .filter(([key]) => key.startsWith(`${collection}/`))
        .map(([, doc]) => structuredClone(doc));
    },
    write: async (/** @type {string} */ key, /** @type {any} */ doc) => save(key, doc),
    replaceIfUnchanged: (
      /** @type {string} */ key,
      /** @type {any} */ previous,
      /** @type {any} */ doc,
    ) =>
      queueChange(() => {
        if (!isSameJson(stored.get(key), previous)) return false;
        save(key, doc);
        return true;
      }),
    merge: (
      /** @type {string} */ key,
      /** @type {import("../shared/worker/source-merge.js").DocumentMerge} */ merge,
    ) =>
      queueChange(async () => {
        const saved = structuredClone(stored.get(key)) ?? null;
        const merged = await mergeDocument(merge, saved, provenances.get(key) ?? null);
        if (!merged.document) return false;
        const changes = validateSportsData(
          PartOriginChanges,
          await describePartOrigins(merge.readParts(merged.document), merged.sources, merge.at),
        );
        if (!isSameJson(saved, merged.document)) save(key, merged.document);
        saveOrigins(key, changes);
        return true;
      }),
    update: (/** @type {string} */ key, /** @type {(doc: any) => any} */ change) =>
      queueChange(() => {
        const doc = change(structuredClone(stored.get(key)) ?? null);
        if (doc) save(key, doc);
      }),
    remove: (/** @type {string} */ key) =>
      queueChange(() => {
        removals.push(key);
        stored.delete(key);
        provenances.delete(key);
      }),
  };
}
