// Atomic, vendor-scoped associations retain matching evidence and independent uncertainty counts.
import {
  IDENTITY_TYPES,
  IdentityEntry,
  IdentityObservation,
  IdentityFactsUpdate,
  IdentityAssociation,
  IdentityAssociationGuard,
  validateSportsData,
} from "./sports-schema.js";
import { isSameJson } from "../page/compare.js";
import { isMintedId, isRecordType, nameMintedId } from "../page/store-path.js";
import {
  describeMatchEvidence,
  findConfidentMatch,
  nameIdentityGameGroup,
  nameMatchMethod,
} from "./identity-matching.js";
import { readPlayerName } from "./player-name.js";
import { hashTextInFull } from "./hash-text.js";

export const IDENTITY_PREFIX = "identity:";
export const IDENTITY_COVERAGE_KEY = `${IDENTITY_PREFIX}coverage-revision`;
export const IDENTITY_BACKFILL_KEY = `${IDENTITY_PREFIX}backfill`;
export const IDENTITY_ERROR_PREFIX = `${IDENTITY_PREFIX}error:`;
export const IDENTITY_UNREGISTERED_PREFIX = `${IDENTITY_PREFIX}unregistered:`;
export const IDENTITY_RETRY_PREFIX = `${IDENTITY_PREFIX}retry:`;
export const IDENTITY_WORK_KEY = `${IDENTITY_PREFIX}work`;
/** Where a store keeps how its last move of its records to another ID mode went. */
export const IDENTITY_MIGRATION_KEY = `${IDENTITY_PREFIX}migration`;
const SOURCE_REJECTION_PREFIX = `${IDENTITY_PREFIX}source-rejected:`;
const nameSourceRejectionKey = (key) => `${SOURCE_REJECTION_PREFIX}${encodeURIComponent(key)}`;
export const nameIdentityErrorKey = (key, kind) =>
  `${IDENTITY_ERROR_PREFIX}${kind}:${encodeURIComponent(key)}`;
export const IDENTITY_PREFIX_END = namePrefixEnd(IDENTITY_PREFIX);
const VENDOR_PREFIX = `${IDENTITY_PREFIX}vendor:`;
const ENTITY_PREFIX = `${IDENTITY_PREFIX}entity:`;
export const isIdentityVendorKey = (key) => key.startsWith(VENDOR_PREFIX);
const nameStatusKey = (league) => `${IDENTITY_PREFIX}status:${encodeURIComponent(league)}`;
export const IDENTITY_CANDIDATE_PREFIX = `${IDENTITY_PREFIX}candidate:`;
export const IDENTITY_CANDIDATE_END = namePrefixEnd(IDENTITY_CANDIDATE_PREFIX);
export const nameIdentityCandidateGroup = (type, record) =>
  type === "game" ? nameIdentityGameGroup(record) : readPlayerName(record);
export const isIdentityNativeCandidate = (type, entry, vendor) =>
  type !== "game" || !!entry.vendors[vendor];
const nameFactsRevisionKey = (league) =>
  `${IDENTITY_PREFIX}facts-revision:${encodeURIComponent(league)}`;
/**
 * Where a store keeps the ID mode its documents name records by, for a league whose policy names
 * none: "vendor" while they keep the league's IDs, and "internal" once they hold minted ones.
 * @param {string} league
 */
export const nameIdentityModeKey = (league) =>
  `${IDENTITY_PREFIX}id-mode:${encodeURIComponent(league)}`;
export const nameIdentityEntityPrefix = (league, type) =>
  `${ENTITY_PREFIX}${encodeURIComponent(league)}:${type}:`;
export const isIdentityEntityKey = (key, league = null, type = null) =>
  key.startsWith(league === null ? ENTITY_PREFIX : nameIdentityEntityPrefix(league, type));
const nameEntityKey = (league, type, id) =>
  `${nameIdentityEntityPrefix(league, type)}${encodeURIComponent(id)}`;
export const nameIdentityCandidatePrefix = (league, type, record) =>
  `${IDENTITY_CANDIDATE_PREFIX}${encodeURIComponent(league)}:${type}:${encodeURIComponent(nameIdentityCandidateGroup(type, record))}:`;
const nameCandidateKey = (entry) =>
  `${nameIdentityCandidatePrefix(entry.league, entry.type, entry.facts ?? {})}${encodeURIComponent(entry.id)}`;

async function saveCandidateIndex(transaction, previous, entry) {
  const key = nameCandidateKey(entry);
  if (previous && nameCandidateKey(previous) !== key)
    await transaction.delete(nameCandidateKey(previous));
  await saveChanged(transaction, key, entry.id);
}
const nameVendorKey = (league, type, vendor, id) =>
  `${VENDOR_PREFIX}${encodeURIComponent(vendor)}:${encodeURIComponent(league)}:${type}:${encodeURIComponent(id)}`;
const nameProblemKey = (key) => `${IDENTITY_PREFIX}problem:${key}`;
const PROBLEM_PREFIX = nameProblemKey(VENDOR_PREFIX);
export class IdentityFactsChanged extends Error {}

/** @param {"game" | "player"} type */
export const mintIdentityId = (type) => nameMintedId(type, crypto.randomUUID().replaceAll("-", ""));
const createBlankStatus = () => ({ games: 0, players: 0, unmatched: 0, disputed: 0 });

function readProblem(key, value, league) {
  try {
    const parts = key.slice(PROBLEM_PREFIX.length).split(":").map(decodeURIComponent);
    if (parts.length !== 4 || !parts.every(Boolean)) return { reason: "invalid_problem" };
    const [vendor, storedLeague, type, id] = parts;
    if (storedLeague !== league) return null;
    return {
      vendor,
      type,
      id,
      problem: value === "unmatched" || value === "disputed" ? value : "other",
    };
  } catch {
    return { reason: "invalid_problem" };
  }
}

function namePrefixEnd(prefix) {
  return prefix.slice(0, -1) + String.fromCharCode(prefix.charCodeAt(prefix.length - 1) + 1);
}

function listOtherProblemRanges(prefixes) {
  const ranges = [];
  let start = PROBLEM_PREFIX;
  for (const prefix of [...prefixes].sort()) {
    ranges.push({ start, end: prefix });
    start = namePrefixEnd(prefix);
  }
  ranges.push({ start, end: namePrefixEnd(PROBLEM_PREFIX) });
  return ranges;
}

function readUniqueProblems(entries, league, seen) {
  const problems = [];
  for (const [key, value] of entries) {
    if (seen.has(key)) continue;
    seen.add(key);
    const problem = readProblem(key, value, league);
    if (problem) problems.push(problem);
  }
  return problems;
}

function selectProblemSample(pools, limit) {
  const problems = [];
  const rows = Math.max(0, ...pools.map((pool) => pool.length));
  for (let row = 0; row < rows && problems.length < limit; row += 1) {
    for (const pool of pools) {
      if (pool[row]) problems.push(pool[row]);
      if (problems.length === limit) break;
    }
  }
  return problems;
}

/** @param {any} storage @param {string} key @param {any} value */
async function saveChanged(storage, key, value) {
  if (!isSameJson(await storage.get(key), value)) await storage.put(key, value);
}

async function saveIdentityCount(storage, path, count, partial = false) {
  const previous = await storage.get(path);
  if (previous === count || (!previous && !count) || (partial && (previous ?? 0) >= count)) return;
  if (count) await storage.put(path, count);
  else await storage.delete(path);
}

export async function saveIdentityError(storage, key, count, kind = "rejected", partial = false) {
  await saveIdentityCount(storage, nameIdentityErrorKey(key, kind), count, partial);
}

export async function readIdentitySourceRejections(storage, key) {
  return (await storage.get(nameSourceRejectionKey(key))) ?? 0;
}

export async function saveIdentitySourceRejections(storage, key, count) {
  await saveIdentityCount(storage, nameSourceRejectionKey(key), count);
}

export async function saveIdentitySourceProblems(
  storage,
  key,
  rejected,
  unregistered,
  partial = false,
) {
  await saveIdentityError(storage, key, rejected, "rejected", partial);
  await saveIdentityCount(
    storage,
    `${IDENTITY_UNREGISTERED_PREFIX}${encodeURIComponent(key)}`,
    unregistered,
    partial,
  );
}

/** @param {any} transaction @param {string} league @param {string} key @param {string | null} problem @param {boolean} [decisive] */
async function saveProblem(transaction, league, key, problem, decisive = false) {
  const path = nameProblemKey(key);
  const previous = await transaction.get(path);
  if (previous === problem || (previous == null && problem == null)) return;
  if (previous != null && previous !== "unmatched" && problem !== previous && !decisive) return;
  const status = (await transaction.get(nameStatusKey(league))) ?? createBlankStatus();
  if (previous === "unmatched" || previous === "disputed") status[previous] -= 1;
  if (problem) status[problem] += 1;
  if (problem) await transaction.put(path, problem);
  else await transaction.delete(path);
  const association = await transaction.get(key);
  if (association)
    await transaction.put(key, { ...association, associationToken: crypto.randomUUID() });
  await transaction.put(nameStatusKey(league), status);
}

/** @param {any} transaction @param {string} league @param {any} observation */
async function ensureEntity(transaction, league, observation) {
  const { type, internalId, facts = {} } = observation;
  const key = nameEntityKey(league, type, internalId);
  const previous = await transaction.get(key);
  const entry = previous ?? { id: internalId, league, type, vendors: {}, evidence: {} };
  const updated = {
    ...entry,
    facts: {
      ...entry.facts,
      ...Object.fromEntries(
        Object.entries(facts).filter(([, value]) => value !== undefined && value !== null),
      ),
    },
  };
  validateSportsData(IdentityEntry, updated);
  await saveChanged(transaction, key, updated);
  if (!previous || nameCandidateKey(previous) !== nameCandidateKey(updated))
    await saveCandidateIndex(transaction, previous, updated);
  if (!isSameJson(previous?.facts, updated.facts))
    await transaction.put(nameFactsRevisionKey(league), crypto.randomUUID());
  if (!previous) {
    const status = (await transaction.get(nameStatusKey(league))) ?? createBlankStatus();
    status[type === "game" ? "games" : "players"] += 1;
    await transaction.put(nameStatusKey(league), status);
  }
  return {
    entry: updated,
    created: !previous,
    addedFacts: Object.keys(updated.facts).filter((field) => previous?.facts?.[field] == null),
  };
}

/** @param {any} transaction @param {string} league @param {any} observation @param {string | null} nativeVendor */
async function saveAssociation(transaction, league, observation, nativeVendor) {
  const { type, vendor, vendorId, internalId, evidence, decisive = false } = observation;
  const key = nameVendorKey(league, type, vendor, vendorId);
  const previous = await transaction.get(key);
  const { entry, created, addedFacts } = await ensureEntity(transaction, league, observation);
  const needsCoverage =
    vendor === nativeVendor &&
    !hasCoherentAssociation(entry, previous, { league, type, vendor, vendorId, internalId });
  const competingId = entry.vendors[vendor];
  if (
    (previous && previous.internalId !== internalId) ||
    (competingId && competingId !== vendorId)
  ) {
    if (!decisive) {
      await saveProblem(transaction, league, key, "disputed");
      return {
        internalId: previous?.internalId ?? internalId,
        disputed: true,
        created,
        addedFacts,
      };
    }
    if (previous && previous.internalId !== internalId) {
      const oldKey = nameEntityKey(league, type, previous.internalId);
      const oldEntry = await transaction.get(oldKey);
      if (oldEntry?.vendors[vendor] === vendorId) {
        delete oldEntry.vendors[vendor];
        delete oldEntry.evidence[vendor];
        await transaction.put(oldKey, oldEntry);
      }
    }
    if (competingId && competingId !== vendorId) {
      const competingKey = nameVendorKey(league, type, vendor, competingId);
      await transaction.delete(competingKey);
      await saveProblem(transaction, league, competingKey, "unmatched", true);
    }
  }
  entry.vendors[vendor] = vendorId;
  const matchingEvidence =
    evidence.method === "existing-id" && entry.evidence[vendor] && !decisive
      ? entry.evidence[vendor]
      : evidence;
  entry.evidence[vendor] = matchingEvidence;
  validateSportsData(IdentityEntry, entry);
  await saveChanged(transaction, nameEntityKey(league, type, internalId), entry);
  const association = {
    internalId,
    evidence: matchingEvidence,
    type,
    league,
    vendor,
    vendorId,
  };
  const previousAssociation = { ...previous };
  delete previousAssociation.associationToken;
  if (!isSameJson(previousAssociation, association)) {
    const updated = { ...association, associationToken: crypto.randomUUID() };
    validateSportsData(IdentityAssociation, updated);
    await transaction.put(key, updated);
  }
  if (!observation.preserveProblem) await saveProblem(transaction, league, key, null, decisive);
  if (needsCoverage && (await hasMissingCoverage(transaction)))
    await transaction.put(IDENTITY_COVERAGE_KEY, crypto.randomUUID());
  return { internalId, disputed: false, created, addedFacts };
}

async function hasMissingCoverage(transaction) {
  const progress = await transaction.get(IDENTITY_BACKFILL_KEY);
  if (progress?.nativeMissingEntries || progress?.pending?.nativeMissingEntries) return true;
  return (await transaction.list({ prefix: IDENTITY_UNREGISTERED_PREFIX, limit: 1 })).size > 0;
}

function hasCoherentAssociation(
  entry,
  association,
  { league, type, vendor, vendorId, internalId },
) {
  return (
    IdentityEntry.safeParse(entry).success &&
    entry.id === internalId &&
    entry.league === league &&
    entry.type === type &&
    IdentityAssociation.safeParse(association).success &&
    association.internalId === internalId &&
    association.league === league &&
    association.type === type &&
    association.vendor === vendor &&
    association.vendorId === vendorId &&
    entry.vendors[vendor] === vendorId &&
    isSameJson(association.evidence, entry.evidence[vendor])
  );
}

/**
 * The ledger's entry for a record, while one of the vendors holds a coherent association with it,
 * or null.
 * @param {any} transaction @param {string} league @param {"game" | "player"} type
 * @param {string[]} vendors @param {string} internalId
 */
async function readRegisteredEntry(transaction, league, type, vendors, internalId) {
  const entry = await transaction.get(nameEntityKey(league, type, internalId));
  for (const vendor of vendors) {
    const vendorId = entry?.vendors?.[vendor];
    const association = vendorId
      ? await transaction.get(nameVendorKey(league, type, vendor, vendorId))
      : null;
    if (
      hasCoherentAssociation(entry, association, { league, type, vendor, vendorId, internalId })
    )
      return entry;
  }
  return null;
}

async function updateRegisteredFacts(transaction, league, update, vendors) {
  const { type, internalId } = update;
  if (!(await readRegisteredEntry(transaction, league, type, vendors, internalId)))
    return { internalId, missing: true, created: false, addedFacts: [] };
  const saved = await ensureEntity(transaction, league, update);
  return { internalId, missing: false, created: saved.created, addedFacts: saved.addedFacts };
}

/** @typedef {import("zod").infer<typeof IdentityAssociationGuard>} IdentityGuard */

/**
 * Whether a guard is for an entity, and, given a vendor, for that vendor's association with it.
 * @param {unknown} guard
 * @param {{ type: string, id: string }} entity
 * @param {string | null} [vendor]
 */
export const isGuardFor = (guard, entity, vendor = null) => {
  const candidate = /** @type {Partial<IdentityGuard> | null | undefined} */ (guard);
  return (
    candidate?.type === entity.type &&
    candidate.internalId === entity.id &&
    (vendor === null || candidate.vendor === vendor)
  );
};
/** @typedef {{ key: string, rejected: number, unregistered?: number, partial?: boolean }} IdentitySource */

async function readEligibleAssociation(transaction, league, type, vendor, vendorId) {
  const key = nameVendorKey(league, type, vendor, vendorId);
  const association = await transaction.get(key);
  if (typeof association?.internalId !== "string" || !association.internalId) return null;
  if ((await transaction.get(nameProblemKey(key))) != null) return null;
  const entry = await transaction.get(nameEntityKey(league, type, association.internalId));
  if (
    !hasCoherentAssociation(entry, association, {
      league,
      type,
      vendor,
      vendorId,
      internalId: association.internalId,
    })
  )
    return null;
  const token = association.associationToken;
  return {
    league,
    type,
    vendor,
    vendorId,
    internalId: association.internalId,
    associationToken:
      token ??
      (await hashTextInFull(JSON.stringify([key, IdentityAssociation.parse(association)]))),
  };
}

/**
 * The storage transaction owns lookup and creation, including collision checks and reconciliation.
 * @param {any} storage Durable Object storage
 * @param {string} league
 * @param {object} [options]
 * @param {(reader: any) => Promise<string | null>} [options.readNativeVendor] the vendor whose IDs
 *   a record is minted beside, read in each transaction that registers one
 * @param {string[]} [options.formerVendors] vendors the league once named its records by, whose
 *   associations still register the records from then, and whose IDs still resolve
 */
export function createIdentityLookup(
  storage,
  league,
  { readNativeVendor = async () => null, formerVendors = [] } = {},
) {
  /**
   * The records in a native record's candidate group that a former vendor alone registers, which
   * it may turn out to be, with their facts, leaving out those the batch already named.
   * @param {any} transaction @param {"game" | "player"} type @param {string} nativeVendor
   * @param {any} record the native record @param {Set<string>} named
   */
  async function listAdoptableIn(transaction, type, nativeVendor, record, named) {
    const indexed = await transaction.list({
      prefix: nameIdentityCandidatePrefix(league, type, record),
    });
    const adoptable = [];
    for (const id of indexed.values()) {
      const entry = named.has(id)
        ? null
        : await readRegisteredEntry(transaction, league, type, formerVendors, id);
      if (entry && !entry.vendors[nativeVendor]) adoptable.push({ id, ...entry.facts });
    }
    return adoptable;
  }

  /**
   * The internal ID the native vendor's ID names: the one its association names, else that of the
   * one record a former vendor alone registers that it confidently matches, else one minted. Saves
   * the association in the caller's transaction.
   * @param {any} transaction
   * @param {{ type: "game" | "player", vendor: string, vendorId: string, facts?: object }} asked
   *   the native vendor's record
   * @param {any[]} batch every record of the batch, by its native ID and facts
   * @param {Set<string>} named the internal IDs the batch already named
   */
  async function discoverNativeIn(transaction, asked, batch, named) {
    const previous = await transaction.get(
      nameVendorKey(league, asked.type, asked.vendor, asked.vendorId),
    );
    if (previous) return previous.internalId;
    const record = { id: asked.vendorId, ...asked.facts };
    const adoptable = formerVendors.length
      ? await listAdoptableIn(transaction, asked.type, asked.vendor, record, named)
      : [];
    const match = findConfidentMatch(asked.type, record, adoptable, batch);
    let internalId = match ? String(match.candidate.id) : null;
    while (internalId === null) {
      const minted = mintIdentityId(asked.type);
      if (!(await transaction.get(nameEntityKey(league, asked.type, minted)))) internalId = minted;
    }
    const evidence = match
      ? describeMatchEvidence(asked.type, record, nameMatchMethod(asked.type, match.numbered))
      : { method: "discovery" };
    const observation = { ...asked, internalId, evidence };
    validateSportsData(IdentityObservation, observation);
    await saveAssociation(transaction, league, observation, asked.vendor);
    return internalId;
  }

  /** @param {any[]} observations @param {string | null} [factsRevision] @param {boolean} [includeEntries] */
  async function saveObservations(observations, factsRevision = undefined, includeEntries = false) {
    observations.forEach((observation) => validateSportsData(IdentityObservation, observation));
    return storage.transaction(async (transaction) => {
      if (
        factsRevision !== undefined &&
        ((await transaction.get(nameFactsRevisionKey(league))) ?? null) !== factsRevision
      )
        throw new IdentityFactsChanged("Identity facts changed during reconciliation");
      const beforeRevision = includeEntries
        ? ((await transaction.get(nameFactsRevisionKey(league))) ?? null)
        : null;
      const nativeVendor = await readNativeVendor(transaction);
      const results = [];
      for (const observation of observations) {
        const key = nameVendorKey(
          league,
          observation.type,
          observation.vendor,
          observation.vendorId,
        );
        if (observation.disputed) {
          await saveProblem(transaction, league, key, "disputed");
          results.push({
            vendorId: observation.vendorId,
            internalId: observation.internalId ?? null,
            disputed: true,
          });
          continue;
        }
        if (!observation.internalId) {
          await saveProblem(transaction, league, key, "unmatched");
          results.push({ vendorId: observation.vendorId, internalId: null, disputed: false });
          continue;
        }
        const result = await saveAssociation(transaction, league, observation, nativeVendor);
        results.push({
          ...result,
          vendorId: observation.vendorId,
          disputed: result.disputed || (await transaction.get(nameProblemKey(key))) === "disputed",
        });
      }
      const entries = [];
      if (includeEntries)
        for (const observation of observations)
          if (observation.internalId)
            entries.push(
              await transaction.get(
                nameEntityKey(league, observation.type, observation.internalId),
              ),
            );
      return {
        results,
        entries,
        beforeRevision,
        revision: includeEntries
          ? ((await transaction.get(nameFactsRevisionKey(league))) ?? null)
          : null,
      };
    });
  }
  return {
    /** @param {any[]} observations @param {string | null} [factsRevision] */
    save: async (observations, factsRevision = undefined) =>
      (await saveObservations(observations, factsRevision)).results,
    saveWithEntries: (observations) => saveObservations(observations, undefined, true),
    /** @param {"game" | "player"} type @param {string} vendor @param {string} internalId @param {IdentitySource} source */
    recordRegistrationCheck: (type, vendor, internalId, source) =>
      storage.transaction(async (transaction) => {
        const registered =
          (await readRegisteredEntry(
            transaction,
            league,
            type,
            [vendor, ...formerVendors],
            internalId,
          )) !== null;
        const missing = registered ? 0 : 1;
        await saveIdentitySourceProblems(
          transaction,
          source.key,
          source.rejected + missing,
          (source.unregistered ?? 0) + missing,
          source.partial ?? false,
        );
        return registered;
      }),
    /** @param {any[]} updates @param {IdentitySource | null} [source] @param {any} [transaction] */
    async updateRegisteredFacts(updates, source = null, transaction = null) {
      updates.forEach((update) => validateSportsData(IdentityFactsUpdate, update));
      const updateFacts = async (transaction) => {
        const beforeRevision = (await transaction.get(nameFactsRevisionKey(league))) ?? null;
        const results = [];
        const entries = [];
        for (const update of updates) {
          const result = await updateRegisteredFacts(transaction, league, update, [
            update.vendor,
            ...formerVendors,
          ]);
          results.push(result);
          if (!result.missing)
            entries.push(
              await transaction.get(nameEntityKey(league, update.type, update.internalId)),
            );
        }
        if (source) {
          const missing = results.filter((result) => result.missing).length;
          await saveIdentitySourceProblems(
            transaction,
            source.key,
            source.rejected + missing,
            (source.unregistered ?? 0) + missing,
            source.partial ?? false,
          );
        }
        return {
          results,
          entries,
          beforeRevision,
          revision: (await transaction.get(nameFactsRevisionKey(league))) ?? null,
        };
      };
      return transaction ? updateFacts(transaction) : storage.transaction(updateFacts);
    },
    async indexCandidate(type, id) {
      await storage.transaction(async (transaction) => {
        const entry = await transaction.get(nameEntityKey(league, type, id));
        if (entry) await saveCandidateIndex(transaction, null, entry);
      });
    },
    /**
     * The ID the store keeps each of the league's records under, by the ID mode it holds: the
     * league's own while it keeps the league's IDs, and otherwise its ID in the ledger, taken as
     * the ledger first sees it from the record a former vendor named that it confidently matches,
     * or else minted. One transaction reads the mode and names the whole batch, so a
     * switch never splits one, and an empty batch opens none.
     * @param {"game" | "player"} type
     * @param {{ vendorId: string, facts?: object }[]} records
     * @returns {Promise<Map<string, string>>} each record's ID, by the league's
     */
    async nameStoreIds(type, records) {
      if (records.length === 0) return new Map();
      return storage.transaction(async (transaction) => {
        const nativeVendor = await readNativeVendor(transaction);
        const ids = new Map();
        if (!nativeVendor) {
          for (const { vendorId } of records) ids.set(vendorId, vendorId);
          return ids;
        }
        const batch = records.map(({ vendorId, facts }) => ({ id: vendorId, ...facts }));
        for (const { vendorId, facts } of records) {
          if (ids.has(vendorId)) continue;
          const asked = { type, vendor: nativeVendor, vendorId, facts };
          const named = new Set(ids.values());
          ids.set(vendorId, await discoverNativeIn(transaction, asked, batch, named));
        }
        return ids;
      });
    },
    /** @param {"game" | "player"} type @param {string} vendor @param {string} id */
    async read(type, vendor, id) {
      return (await storage.get(nameVendorKey(league, type, vendor, id)))?.internalId ?? null;
    },
    /**
     * The internal ID an asked ID names: itself when the ledger holds it as one, else the one the
     * vendor's ID maps to, or null when the ledger knows neither.
     * @param {"game" | "player"} type @param {string} vendor @param {string} id
     */
    resolve: (type, vendor, id) =>
      storage.transaction(async (transaction) => {
        if (await transaction.get(nameEntityKey(league, type, id))) return id;
        return (
          (await readEligibleAssociation(transaction, league, type, vendor, id))?.internalId ?? null
        );
      }),
    /**
     * The vendor's ID for a record the ledger holds, or undefined when the ledger holds no such
     * record, and null when it holds one the vendor doesn't name by an eligible association. A
     * record named by the vendor's own ID needs no association to vouch for it.
     * @param {"game" | "player"} type @param {string} vendor @param {string} internalId
     */
    readVendorId: (type, vendor, internalId) =>
      storage.transaction(async (transaction) => {
        const entry = await transaction.get(nameEntityKey(league, type, internalId));
        if (!entry) return undefined;
        const vendorId = entry.vendors?.[vendor];
        if (!vendorId) return null;
        if (vendorId === internalId) return vendorId;
        const association = await readEligibleAssociation(
          transaction,
          league,
          type,
          vendor,
          vendorId,
        );
        return association?.internalId === internalId ? vendorId : null;
      }),
    /** @param {"game" | "player"} type @param {string} vendor @param {string} vendorId @returns {Promise<IdentityGuard | null>} */
    readEligible: (type, vendor, vendorId) =>
      storage.transaction((transaction) =>
        readEligibleAssociation(transaction, league, type, vendor, vendorId),
      ),
    /** @param {any} transaction @param {IdentityGuard[]} guards */
    async validateGuards(transaction, guards) {
      if (!Array.isArray(guards) || !guards.length) return false;
      for (const guard of guards) {
        if (!IdentityAssociationGuard.safeParse(guard).success || guard.league !== league)
          return false;
        const current = await readEligibleAssociation(
          transaction,
          league,
          guard.type,
          guard.vendor,
          guard.vendorId,
        );
        if (!current || !isSameJson(current, guard)) return false;
      }
      return true;
    },
    /** @param {"game" | "player"} type @param {string} id */
    readEntry: (type, id) => storage.get(nameEntityKey(league, type, id)),
    async countMappingConflicts(key, vendors = null) {
      return storage.transaction(async (transaction) => {
        const value = await transaction.get(key);
        if (!value) return 0;
        let conflicts = 0;
        if (isIdentityEntityKey(key, league, value.type)) {
          for (const [vendor, id] of Object.entries(value.vendors)) {
            if (vendors && !vendors.includes(vendor)) continue;
            const mapping = await transaction.get(nameVendorKey(league, value.type, vendor, id));
            if (mapping?.internalId === value.id) continue;
            if (mapping) {
              const owner = await transaction.get(
                nameEntityKey(league, value.type, mapping.internalId),
              );
              // A broken forward relation is counted from its vendor key.
              if (owner?.vendors[vendor] !== id) continue;
            }
            conflicts += 1;
          }
        } else if (isIdentityVendorKey(key) && value.league === league) {
          const entry = await transaction.get(nameEntityKey(league, value.type, value.internalId));
          if (entry?.vendors[value.vendor] !== value.vendorId) conflicts += 1;
        }
        return conflicts;
      });
    },
    async readProblems(limit, vendors) {
      const probe = await storage.list({ prefix: PROBLEM_PREFIX, limit: 1 });
      if (!probe.size) return { problems: [], truncated: false };
      const prefixes = [...new Set(vendors)].flatMap((vendor) =>
        IDENTITY_TYPES.map((type) => nameProblemKey(nameVendorKey(league, type, vendor, ""))),
      );
      const windows = [
        ...prefixes.map((prefix) => ({ prefix })),
        ...listOtherProblemRanges(prefixes),
      ];
      const entries = await Promise.all(
        windows.map((window) =>
          storage.list({
            prefix: PROBLEM_PREFIX,
            reverse: true,
            limit: limit + 1,
            ...window,
          }),
        ),
      );
      const seen = new Set();
      const pools = entries.map((window) => readUniqueProblems(window, league, seen));
      return {
        problems: selectProblemSample(pools, limit),
        truncated:
          entries.some((window) => window.size > limit) ||
          pools.reduce((total, pool) => total + pool.length, 0) > limit,
      };
    },
    readStatus: async () => (await storage.get(nameStatusKey(league))) ?? createBlankStatus(),
    readFactsRevision: async () => (await storage.get(nameFactsRevisionKey(league))) ?? null,
  };
}

/**
 * The league's ID for a record the ledger doesn't hold: the ID itself, as a store still on vendor
 * IDs names its records by the league's, but never a minted one, which no league names.
 * @param {"game" | "player"} type @param {string} id
 */
const nameUnlistedLeagueId = (type, id) => (isMintedId(type, id) ? null : id);

/**
 * How readers name a record: an asked ID becomes the ledger's internal ID for it, a read of the
 * league asks for the record by the league's own ID, and the records a read of the league answers
 * with take the IDs the store keeps them under.
 * @param {ReturnType<typeof createIdentityLookup>} lookup
 * @param {string} leagueVendor the league's own vendor
 * @param {string[]} [formerVendors] vendors the league once named its records by, whose IDs still
 *   resolve
 */
export const createRecordIds = (lookup, leagueVendor, formerVendors = []) => ({
  /** @param {"game" | "player"} type @param {string} id */
  async resolve(type, id) {
    for (const vendor of [leagueVendor, ...formerVendors]) {
      const internalId = await lookup.resolve(type, vendor, id);
      if (internalId !== null) return internalId;
    }
    return id;
  },
  /**
   * The league's ID for a record, or null when the league doesn't name it.
   * @param {"game" | "player"} type @param {string} id
   */
  async nameLeagueId(type, id) {
    const vendorId = await lookup.readVendorId(type, leagueVendor, id);
    return vendorId === undefined ? nameUnlistedLeagueId(type, id) : vendorId;
  },
  nameStoreIds: lookup.nameStoreIds,
});

/** @typedef {ReturnType<typeof createRecordIds>} RecordIds */

/**
 * A store without a ledger names each record by the league's ID.
 * @type {RecordIds}
 */
export const LEAGUE_RECORD_IDS = {
  resolve: async (type, id) => id,
  nameLeagueId: async (type, id) => nameUnlistedLeagueId(type, id),
  nameStoreIds: async (type, records) =>
    new Map(records.map(({ vendorId }) => [vendorId, vendorId])),
};

const DOCUMENT_RECORD_PREFIXES = [
  SOURCE_REJECTION_PREFIX,
  IDENTITY_UNREGISTERED_PREFIX,
  IDENTITY_RETRY_PREFIX,
];
const KEPT_KEYS = new Set([IDENTITY_COVERAGE_KEY, IDENTITY_WORK_KEY, IDENTITY_MIGRATION_KEY]);
const KEPT_PREFIXES = [
  nameStatusKey(""),
  nameFactsRevisionKey(""),
  nameIdentityModeKey(""),
  nameProblemKey(""),
];

/**
 * The part of a key before the stored document a count or retry evidence is kept for, or null for
 * a record kept for no document.
 * @param {string} key
 */
function readDocumentRecordPrefix(key) {
  if (key.startsWith(IDENTITY_ERROR_PREFIX)) return key.slice(0, key.lastIndexOf(":") + 1);
  return DOCUMENT_RECORD_PREFIXES.find((prefix) => key.startsWith(prefix)) ?? null;
}

/** @param {string} key */
const readCandidateType = (key) => key.slice(IDENTITY_CANDIDATE_PREFIX.length).split(":")[1];

/**
 * Whether `renameIdentityRecord` knows how to move a ledger record.
 * @param {string} key
 */
export function isRenamableIdentityRecord(key) {
  if (key.startsWith(ENTITY_PREFIX) || key.startsWith(VENDOR_PREFIX)) return true;
  if (key.startsWith(IDENTITY_CANDIDATE_PREFIX)) return isRecordType(readCandidateType(key));
  return (
    key === IDENTITY_BACKFILL_KEY ||
    readDocumentRecordPrefix(key) !== null ||
    KEPT_KEYS.has(key) ||
    KEPT_PREFIXES.some((prefix) => key.startsWith(prefix))
  );
}

/**
 * A ledger record as it is once a store's records take other IDs, or null to drop it. An entity
 * and the associations and candidate index naming it take its new internal ID, and a count or retry
 * evidence kept for a stored document follows that document's key. The audit's progress names
 * documents by their old keys, so it goes, and coverage is checked again. A record
 * `isRenamableIdentityRecord` refuses throws, so none keeps IDs no reader resolves.
 * @param {string} key
 * @param {any} value
 * @param {object} renames
 * @param {(type: "game" | "player", id: string) => string} renames.renameId
 * @param {(key: string) => string | null | undefined} renames.renameDocument a stored document's
 *   new key, null once it's gone, and undefined for a key that names no stored document
 * @returns {{ key: string, value: any } | null}
 */
export function renameIdentityRecord(key, value, { renameId, renameDocument }) {
  if (!isRenamableIdentityRecord(key)) throw new Error("The ledger holds a record no rename knows");
  if (key.startsWith(ENTITY_PREFIX)) {
    const id = renameId(value.type, value.id);
    return { key: nameEntityKey(value.league, value.type, id), value: { ...value, id } };
  }
  if (key.startsWith(VENDOR_PREFIX))
    return { key, value: { ...value, internalId: renameId(value.type, value.internalId) } };
  if (key.startsWith(IDENTITY_CANDIDATE_PREFIX)) {
    const id = renameId(/** @type {"game" | "player"} */ (readCandidateType(key)), value);
    return { key: `${key.slice(0, key.lastIndexOf(":") + 1)}${encodeURIComponent(id)}`, value: id };
  }
  if (key === IDENTITY_BACKFILL_KEY) return null;
  const documentPrefix = readDocumentRecordPrefix(key);
  if (documentPrefix === null) return { key, value };
  const documentKey = decodeURIComponent(key.slice(documentPrefix.length));
  const renamed = renameDocument(documentKey);
  if (renamed === null) return null;
  return { key: `${documentPrefix}${encodeURIComponent(renamed ?? documentKey)}`, value };
}
