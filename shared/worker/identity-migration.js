// Moving a store's records to another ID mode: every stored record that names a game or player by
// the mode it leaves takes the ID the ledger gives it in the mode it enters, in one transaction with
// the ledger's own entries and the store's ID mode, so readers, ingestion and preparation switch
// together. Every stored key must match a rule, so a record no rule knows refuses the move rather
// than keeping an ID no reader resolves, and the refusal names each kind of record no rule knows, up
// to a limit, so one change can name them all.
import { isSameJson } from "../page/compare.js";
import { isMintedId, isRecordId, isStoreDocumentPath } from "../page/store-path.js";
import { nameProvenanceKey, renamePartOrigins } from "./part-provenance.js";
import { IDENTITY_TYPES } from "./sports-schema.js";
import { deleteInBatches, putInBatches } from "./storage-batches.js";
import { isSavedByRelease } from "./saved-release.js";
import {
  IDENTITY_MIGRATION_KEY,
  IDENTITY_PREFIX,
  isIdentityEntityKey,
  isRenamableIdentityRecord,
  mintIdentityId,
  nameIdentityModeKey,
  renameIdentityRecord,
} from "./identity.js";

/** The most keys a store may hold for its move to finish in one transaction. */
export const MIGRATION_KEY_LIMIT = 50_000;
const LIST_LIMIT = 1_000;
const HOUR_MS = 60 * 60 * 1000;
const COVERAGE_RETRY_MS = HOUR_MS;
const REFUSAL_RETRY_MS = 24 * HOUR_MS;
const PROVENANCE_PREFIX = nameProvenanceKey("");
/** The most kinds a refusal names, so health stays small however many a store holds. */
const UNKNOWN_KIND_LIMIT = 20;

/**
 * Why a move can't finish, named without any stored value, since health shows it.
 */
class MigrationRefusal extends Error {
  /** @param {string} reason @param {string[]} [kinds] @param {ErrorOptions} [options] */
  constructor(reason, kinds = [], options = undefined) {
    super(reason, options);
    this.reason = reason;
    this.kinds = kinds;
  }
}

/**
 * @typedef {object} RecordIds the ID each record takes in the mode a move enters
 * @property {(id: string | null) => string | null} game a game's, refusing one the ledger lacks
 * @property {(id: string | null) => string | null} player a player's, refusing one the ledger lacks
 * @property {(type: "game" | "player", id: string) => string | null} find a record's, or null
 *   for one the ledger lacks, for what the store can read again
 */

/**
 * @typedef {object} RecordParts how a document's parts read and take new names, for its provenance
 * @property {(document: any) => Record<string, unknown>} readParts
 * @property {(name: string, ids: RecordIds) => string} renamePart
 */

/**
 * @typedef {object} StoreRecordRename
 * @property {(key: string) => boolean} matches
 * @property {(key: string, value: any, ids: RecordIds) => { key: string, value: any } | null} rename
 *   the record as the new mode keeps it, or null to drop it
 * @property {RecordParts} [parts]
 */

/** @type {StoreRecordRename["rename"]} */
export const keep = (key, value) => ({ key, value });

/** @type {StoreRecordRename["rename"]} */
export const drop = () => null;

/**
 * A record whose keys name records, with each key renamed, and an entry whose key renames to null
 * left out.
 * @param {Record<string, any>} record
 * @param {(key: string) => string | null} renameKey
 */
export function renameKeys(record, renameKey) {
  return Object.fromEntries(
    Object.entries(record).flatMap(([key, value]) => {
      const renamed = renameKey(key);
      return renamed === null ? [] : [[renamed, value]];
    }),
  );
}

/**
 * The ID a document in a collection is kept under, or null for a key that names no such record.
 * @param {string} collection @param {"game" | "player"} type @param {string} key
 */
export function readRecordKey(collection, type, key) {
  if (!isStoreDocumentPath(key)) return null;
  const [keyCollection, id] = key.split("/");
  return keyCollection === collection && isRecordId(type, id) ? id : null;
}

/**
 * A key with its hexadecimal runs and numbers masked, so a refusal names the kind of record it
 * met without naming the record.
 * @param {string} key
 */
const maskKey = (key) => key.replace(/[0-9a-f]{8,}/gi, "<h>").replace(/\d+/g, "<n>");

const nameLedgerKind = (key) =>
  `${IDENTITY_PREFIX}${key.slice(IDENTITY_PREFIX.length).split(":")[0]}`;

/**
 * The kind of a stored record a refusal names: a ledger record's kind, or any other record's key
 * masked.
 * @param {string} key
 */
const nameRecordKind = (key) =>
  key.startsWith(IDENTITY_PREFIX) ? nameLedgerKind(key) : maskKey(key);

/**
 * Each record's ID in the mode a move enters, by its ID in the mode it leaves, from the ledger's
 * entities: a minted one for each record named by a source's ID, or a source's ID for each record
 * named by a minted one.
 * @param {[string, any][]} entities
 * @param {object} move
 * @param {string[]} move.vendors the league's sources, its own first, then those it left
 * @param {"vendor" | "internal"} move.target
 */
function mapEntityIds(entities, { vendors, target }) {
  /** @type {Record<string, Map<string, string>>} */
  const maps = Object.fromEntries(IDENTITY_TYPES.map((type) => [type, new Map()]));
  const taken = new Set();
  for (const [key, entity] of entities) {
    const id = mapEntityId(entity, { vendors, target, taken });
    if (id === null) throw new MigrationRefusal("unmapped-record", [nameRecordKind(key)]);
    maps[entity.type].set(entity.id, id);
  }
  return maps;
}

/**
 * An entity's ID in the mode a move enters, or null when the ledger can't give it one. A record
 * goes back to the ID of the first source that names it, since a record only a source the league
 * left ever named has no ID from the one it reads now.
 * @param {any} entity
 * @param {object} move
 * @param {string[]} move.vendors
 * @param {"vendor" | "internal"} move.target
 * @param {Set<string>} move.taken
 */
function mapEntityId(entity, { vendors, target, taken }) {
  if (!IDENTITY_TYPES.includes(entity.type)) return null;
  const vendorIds = vendors
    .map((vendor) => entity.vendors?.[vendor])
    .filter((id) => typeof id === "string");
  if (target === "vendor")
    return isMintedId(entity.type, entity.id) ? (vendorIds[0] ?? null) : null;
  if (!vendorIds.includes(entity.id) || isMintedId(entity.type, entity.id)) return null;
  return mintUnusedId(entity.type, taken);
}

/** @param {"game" | "player"} type @param {Set<string>} taken */
function mintUnusedId(type, taken) {
  let id = mintIdentityId(type);
  while (taken.has(id)) id = mintIdentityId(type);
  taken.add(id);
  return id;
}

/**
 * @param {Record<string, Map<string, string>>} maps
 * @returns {RecordIds & { rename: (type: "game" | "player", id: string) => string }}
 */
function createRecordIds(maps) {
  const find = (type, id) => maps[type].get(id) ?? null;
  const rename = (type, id) => {
    const renamed = find(type, id);
    if (renamed === null) throw new MigrationRefusal("unmapped-record");
    return renamed;
  };
  return {
    game: (id) => (id === null ? null : rename("game", id)),
    player: (id) => (id === null ? null : rename("player", id)),
    find,
    rename,
  };
}

/** @param {any} transaction */
async function listAllEntries(transaction) {
  /** @type {Map<string, any>} */
  const entries = new Map();
  let startAfter;
  for (;;) {
    const page = await transaction.list({ startAfter, limit: LIST_LIMIT });
    for (const [key, value] of page) entries.set(key, value);
    if (entries.size > MIGRATION_KEY_LIMIT) throw new MigrationRefusal("too-large");
    if (page.size < LIST_LIMIT) return entries;
    startAfter = [...page.keys()].at(-1);
  }
}

/**
 * A stored record's rename, whose refusal or failure names the record's kind, so health says which
 * record the move stopped at.
 * @template T
 * @param {string} key the record's key, or its document's for a document's provenance
 * @param {() => T | Promise<T>} rename
 * @returns {Promise<T>}
 */
async function renameRecord(key, rename) {
  try {
    return await rename();
  } catch (error) {
    const kinds = [nameRecordKind(key)];
    if (error instanceof MigrationRefusal) throw new MigrationRefusal(error.reason, kinds);
    throw new MigrationRefusal("failed", kinds, { cause: error });
  }
}

/**
 * The kind of each stored record no rule knows, in key order, the first `UNKNOWN_KIND_LIMIT` of
 * them.
 * @param {Map<string, any>} entries
 * @param {StoreRecordRename[]} rules
 */
function listUnknownKinds(entries, rules) {
  const kinds = new Set();
  for (const key of entries.keys()) {
    if (!isKnownRecord(key, rules)) kinds.add(nameRecordKind(key));
  }
  return [...kinds].slice(0, UNKNOWN_KIND_LIMIT);
}

/**
 * Whether a rule renames a stored record. A document's provenance follows its document.
 * @param {string} key
 * @param {StoreRecordRename[]} rules
 */
function isKnownRecord(key, rules) {
  if (key.startsWith(PROVENANCE_PREFIX)) return true;
  if (key.startsWith(IDENTITY_PREFIX)) return isRenamableIdentityRecord(key);
  return rules.some((rule) => rule.matches(key));
}

/** @param {Map<string, any>} entries @param {StoreRecordRename[]} rules */
function refuseUnknownRecords(entries, rules) {
  const kinds = listUnknownKinds(entries, rules);
  if (kinds.length) throw new MigrationRefusal("unknown-record", kinds);
}

/**
 * Every stored record as the mode a move enters keeps it, keyed by its key in that mode, once
 * every record matches a rule.
 * @param {Map<string, any>} entries
 * @param {StoreRecordRename[]} rules
 * @param {ReturnType<typeof createRecordIds>} ids
 */
async function planRecords(entries, rules, ids) {
  /** @type {Map<string, any>} */
  const planned = new Map();
  /** @type {Map<string, { key: string | null, value: any, rule: StoreRecordRename }>} */
  const documents = new Map();
  /** @param {string} key @param {{ key: string, value: any } | null} renamed */
  const place = (key, renamed) => {
    if (!renamed) return;
    if (planned.has(renamed.key))
      throw new MigrationRefusal("duplicate-record", [nameRecordKind(key)]);
    planned.set(renamed.key, renamed.value);
  };

  for (const [key, value] of entries) {
    if (key.startsWith(IDENTITY_PREFIX) || key.startsWith(PROVENANCE_PREFIX)) continue;
    const rule = /** @type {StoreRecordRename} */ (
      rules.find((candidate) => candidate.matches(key))
    );
    const renamed = await renameRecord(key, () => rule.rename(key, value, ids));
    documents.set(key, { key: renamed?.key ?? null, value: renamed?.value, rule });
    place(key, renamed);
  }

  const renameDocument = (key) => (documents.has(key) ? documents.get(key).key : undefined);
  for (const [key, value] of entries) {
    if (!key.startsWith(IDENTITY_PREFIX)) continue;
    const renamed = await renameRecord(key, () =>
      renameIdentityRecord(key, value, { renameId: ids.rename, renameDocument }),
    );
    place(key, renamed);
  }

  for (const [key, provenance] of entries) {
    if (!key.startsWith(PROVENANCE_PREFIX)) continue;
    const documentKey = key.slice(PROVENANCE_PREFIX.length);
    const document = documents.get(documentKey);
    const renamed = await renameRecord(documentKey, () =>
      renameProvenance(provenance, documentKey, entries, document, ids),
    );
    place(documentKey, renamed);
  }
  return planned;
}

/**
 * A document's provenance under its new key, with each part's origin under its new name, or null
 * once the document is gone.
 */
async function renameProvenance(provenance, documentKey, entries, document, ids) {
  if (!document?.key) return null;
  const before = entries.get(documentKey);
  if (document.key === documentKey && isSameJson(document.value, before))
    return { key: nameProvenanceKey(documentKey), value: provenance };
  const { parts } = document.rule;
  if (!parts) throw new MigrationRefusal("unknown-document");
  return {
    key: nameProvenanceKey(document.key),
    value: await renamePartOrigins(provenance, {
      from: parts.readParts(before),
      to: parts.readParts(document.value),
      renamePart: (name) => parts.renamePart(name, ids),
    }),
  };
}

/** @param {any} transaction @param {Map<string, any>} entries @param {Map<string, any>} planned */
async function saveChanges(transaction, entries, planned) {
  const removed = [...entries.keys()].filter((key) => !planned.has(key));
  const changed = [...planned].filter(([key, value]) => !isSameJson(entries.get(key), value));
  await deleteInBatches(transaction, removed);
  await putInBatches(transaction, changed);
  return changed.length + removed.length;
}

/**
 * @param {any} transaction
 * @param {object} move
 * @param {string} move.league
 * @param {string[]} move.vendors
 * @param {"vendor" | "internal"} move.target
 * @param {StoreRecordRename[]} move.rules
 * @param {object} move.marker
 * @param {() => number} move.now
 */
async function moveRecords(transaction, { league, vendors, target, rules, marker, now }) {
  const entries = await listAllEntries(transaction);
  refuseUnknownRecords(entries, rules);
  const entities = [...entries].filter(([key]) =>
    IDENTITY_TYPES.some((type) => isIdentityEntityKey(key, league, type)),
  );
  const ids = createRecordIds(mapEntityIds(entities, { vendors, target }));
  const planned = await planRecords(entries, rules, ids);
  planned.set(nameIdentityModeKey(league), target);
  planned.set(IDENTITY_MIGRATION_KEY, entries.get(IDENTITY_MIGRATION_KEY));
  const changed = await saveChanges(transaction, entries, planned);
  const finished = { ...marker, migratedAt: new Date(now()).toISOString(), changed };
  await transaction.put(IDENTITY_MIGRATION_KEY, finished);
  return finished;
}

/**
 * Moves a store's records to the target ID mode, once, recording in the ledger how it went. A
 * move to minted IDs waits for the ledger's coverage, and a refused one tries again later, or as
 * soon as another release runs, since a release is what changes a refusal's cause; each refusal
 * leaves every record as it was. A failure, a rename's bug or storage's, is saved as a refusal and
 * its error thrown, so the store logs it.
 * @param {any} storage
 * @param {object} move
 * @param {string} move.league
 * @param {string} move.vendor the league's own vendor, whose IDs the store keeps in vendor mode
 * @param {string[]} move.formerVendors vendors the league once named its records by, whose IDs a
 *   record only they name keeps in vendor mode
 * @param {"vendor" | "internal"} move.target
 * @param {StoreRecordRename[]} move.rules every stored record's rename, the first match taking it
 * @param {string | null} move.release the commit the Worker was built from, or null outside a
 *   deploy
 * @param {() => Promise<boolean>} move.isCovered whether the ledger covers every stored record
 * @param {() => number} move.now
 */
export async function migrateStoreIds(
  storage,
  { league, vendor, formerVendors, target, rules, release, isCovered, now },
) {
  const mode = (await storage.get(nameIdentityModeKey(league))) ?? "vendor";
  if (mode === target) return null;
  const marker = (await storage.get(IDENTITY_MIGRATION_KEY)) ?? null;
  const at = now();
  const attempt = { target, release, at };
  if (isSavedByThisRelease(marker, attempt)) {
    if (at < Date.parse(marker.retryAt ?? "")) return null;
    if (!marker.migratedAt && !marker.refusal)
      return saveRefusal(storage, attempt, new MigrationRefusal("unfinished"), REFUSAL_RETRY_MS);
  }
  if (target === "internal" && !(await isCovered()))
    return saveRefusal(storage, attempt, new MigrationRefusal("coverage"), COVERAGE_RETRY_MS);

  const started = { target, release, startedAt: new Date(at).toISOString() };
  await storage.put(IDENTITY_MIGRATION_KEY, started);
  try {
    return await storage.transaction((transaction) =>
      moveRecords(transaction, {
        league,
        vendors: [vendor, ...formerVendors],
        target,
        rules,
        marker: started,
        now,
      }),
    );
  } catch (error) {
    const refusal = error instanceof MigrationRefusal ? error : new MigrationRefusal("failed");
    const marker = await saveRefusal(storage, attempt, refusal, REFUSAL_RETRY_MS);
    if (refusal.reason !== "failed") return marker;
    throw refusal.cause ?? error;
  }
}

/**
 * @typedef {object} MoveAttempt
 * @property {"vendor" | "internal"} target
 * @property {string | null} release
 * @property {number} at
 */

/**
 * Whether the move last saved was this release's toward this target, so its wait or its crash
 * holds this attempt back. One an earlier release saved never does.
 * @param {any} marker @param {MoveAttempt} attempt
 */
const isSavedByThisRelease = (marker, { target, release }) =>
  marker?.target === target && isSavedByRelease(marker, release);

/**
 * @param {any} storage @param {MoveAttempt} attempt @param {MigrationRefusal} refusal
 * @param {number} retryMs
 */
async function saveRefusal(storage, { target, release, at }, refusal, retryMs) {
  const marker = {
    target,
    release,
    refusal: refusal.reason,
    ...(refusal.kinds.length ? { kinds: refusal.kinds } : {}),
    at: new Date(at).toISOString(),
    retryAt: new Date(at + retryMs).toISOString(),
  };
  await storage.put(IDENTITY_MIGRATION_KEY, marker);
  return marker;
}
