// Additive facts and identity registration for stored sports documents.
import { isStoreDocumentPath } from "../page/store-path.js";
import { isSameJson } from "../page/compare.js";
import { isPlainObject } from "../page/json-shape.js";
import {
  createIdentityLookup,
  createRecordIds,
  isIdentityEntityKey,
  isIdentityVendorKey,
  IDENTITY_COVERAGE_KEY,
  IDENTITY_EVIDENCE_WRITER_KEY,
  invalidateIdentityEvidence,
  IDENTITY_ERROR_PREFIX,
  IDENTITY_MIGRATION_KEY,
  nameIdentityModeKey,
  saveIdentityError,
  saveIdentitySourceProblems,
} from "./identity.js";
import { nameJobKey } from "./background-job.js";
import { DETAIL_ANSWER_PREFIX, DETAIL_READS_JOB } from "./detail-reads.js";
import { readIdentityDiagnosis } from "./identity-diagnostics.js";
import { createIdentityBackfill, AUDIT_PHASES } from "./identity-backfill.js";
import { migrateStoreIds } from "./identity-migration.js";

const CACHED_ANSWER_PREFIX = nameJobKey(DETAIL_READS_JOB, DETAIL_ANSWER_PREFIX);
const isCachedAnswerKey = (key) => key.startsWith(CACHED_ANSWER_PREFIX);
// Only stored documents and cached detail answers register identities, so a count kept on any
// other key, like a kept feed's, counts nothing coverage stands on.
/** @param {string} key */
const isSourceKey = (key) => isCachedAnswerKey(key) || isStoreDocumentPath(key);
/** @param {string} key */
const isAuditedKey = (key) =>
  isSourceKey(key) || isIdentityEntityKey(key) || isIdentityVendorKey(key);
const FAILED_PREFIX = `${IDENTITY_ERROR_PREFIX}failed:`;
const ERROR_SCAN_LIMIT = 20;
const PLAYER_FIELDS = new Set(["players", "batters", "pitchers", "starters", "leaders"]);
const GAME_FIELDS = new Set([
  "games",
  "nearestGames",
  "previous",
  "next",
  "lastFinal",
  "allStar",
  "nextGame",
  "lastGame",
  "lastGames",
  "boxScore",
]);

/** @param {any} side */
const readTeam = (side) => (typeof side === "string" ? side : (side?.team ?? side?.id ?? null));
const hasIdentifier = (value) =>
  (typeof value === "string" && value.length > 0) || (Number.isInteger(value) && value > 0);

/**
 * @typedef {object} IdentityPolicy
 * @property {string} league
 * @property {string} vendor
 * @property {"vendor" | "internal"} [nativeIdMode] the ID mode every store of the league holds;
 *   without it, each store follows the mode it keeps, "vendor" until it keeps another
 * @property {"vendor" | "internal"} [storeIdMode] the ID mode each store moves its records to,
 *   once the ledger covers them, for a league whose stores began on the league's IDs
 * @property {string[]} [formerVendors] vendors the league once named its records by, whose
 *   associations still register the records from then, and whose IDs still resolve
 * @property {(key: string, field: string) => "player" | "game" | null} [readChildType]
 * @property {number} [auditVersionOffset] the league's nonnegative addition to the shared audit version
 * @property {import("./identity-backfill.js").WorkPace} [auditPace] how fast the league's stores
 *   check their coverage, in place of the shared pace
 * @property {string[]} gameFactFields
 * @property {(record: any, season: number | null) => object} readGameFacts
 * @property {(id: string) => object} readSeriesFacts
 * @property {import("./identity-backfill.js").EvidencePolicy} [evidence]
 */

/**
 * What a conditional publication checks in its transaction before it saves anything, and what it
 * saves beside the document there.
 * @typedef {object} PublishCondition
 * @property {(transaction: any, current: any) => Promise<boolean>} admits
 * @property {(transaction: any) => Promise<void>} saveBeside
 */

/** @param {any} storage @param {IdentityPolicy} policy @param {() => number} [now] */
export function createIdentityDocuments(storage, policy, now = Date.now) {
  const isInternalMode = async (reader) =>
    (policy.nativeIdMode ?? (await reader.get(nameIdentityModeKey(policy.league)))) === "internal";
  const lookup = createIdentityLookup(storage, policy.league, {
    readNativeVendor: async (reader) => ((await isInternalMode(reader)) ? policy.vendor : null),
    formerVendors: policy.formerVendors,
    onGameChange: policy.evidence?.isSourceKey ? invalidateIdentityEvidence : null,
  });
  const isEvidenceSource = async (key) => !!(await policy.evidence?.isSourceKey?.(key));
  async function invalidateEvidenceSource(transaction, key, previous, next) {
    if (!(await isEvidenceSource(key))) return;
    const readValue = policy.evidence.readSourceValue ?? ((_key, value) => value);
    if (!isSameJson(readValue(key, previous, now()), readValue(key, next, now())))
      await invalidateIdentityEvidence(transaction);
  }
  async function writeEvidenceSource(key, value) {
    const write = (transaction) =>
      value === undefined ? transaction.delete(key) : transaction.put(key, value);
    if (!(await isEvidenceSource(key))) return write(storage);
    return storage.transaction(async (transaction) => {
      const previous = await transaction.get(key);
      const result = await write(transaction);
      await invalidateEvidenceSource(transaction, key, previous, value);
      return result;
    });
  }
  /**
   * Withdraws saved evidence when the store's last update came from a release that kept no
   * evidence revisions, as after a rollback, since its writes could change a source unmarked. Only
   * until a release's first update is saved does it also recognize the release it follows.
   * @param {string | null} updatedBy the release that last updated the store
   * @param {string | null} release the release now running
   */
  async function noteEvidenceWriter(updatedBy, release) {
    if (!policy.evidence?.isSourceKey) return;
    await storage.transaction(async (transaction) => {
      const writer = await transaction.get(IDENTITY_EVIDENCE_WRITER_KEY);
      const isTracked =
        !!writer &&
        (writer.release === updatedBy ||
          (writer.release === release && writer.follows === updatedBy));
      if (!isTracked) await invalidateIdentityEvidence(transaction);
      const noted = updatedBy === release ? { release } : { release, follows: updatedBy };
      if (!isSameJson(writer, noted)) await transaction.put(IDENTITY_EVIDENCE_WRITER_KEY, noted);
    });
  }
  const nameExistingIds = (observations) =>
    observations.map((observation) => ({
      ...observation,
      vendorId: observation.internalId,
      evidence: { method: "existing-id" },
    }));

  /** @param {string} key @param {any} document */
  function expandDocument(key, document, known = null) {
    const observations = new Map();
    const matched = /^(?:players|pitchers)\/(\d{4})-(.+)$/.exec(key);
    const isGameDocument = /^(?:games|highlights)\/(?!status$)/.test(key);
    const rootId = isGameDocument
      ? (document?.id ?? document?.boxScore?.id ?? key.split("/")[1])
      : null;
    const season =
      document?.season ??
      document?.year ??
      document?.boxScore?.season ??
      known?.season ??
      (Number(/(?:^|[/:-])(\d{4})(?:$|[-/])/.exec(key)?.[1]) || null);
    const addNative = (type, id, facts) => {
      if (!hasIdentifier(id)) return;
      const internalId = String(id);
      const entryKey = `${type}:${internalId}`;
      const previous = observations.get(entryKey);
      observations.set(entryKey, {
        type,
        vendor: policy.vendor,
        internalId,
        facts: { ...previous?.facts, ...facts },
      });
    };
    if (isGameDocument && rootId) {
      const facts = policy.readGameFacts({ ...document, id: String(rootId) }, season);
      const savedFacts = Object.fromEntries(
        policy.gameFactFields
          .filter((field) => known?.[field] !== undefined)
          .map((field) => [field, known[field]]),
      );
      document = { ...savedFacts, ...facts, ...document };
      addNative("game", rootId, facts);
    }
    if (matched) addNative("player", matched[2], { season: Number(matched[1]) });

    function expandRecord(value, kind, inheritedSeason, team = null) {
      if (!value || typeof value !== "object") return value;
      if (Array.isArray(value))
        return value.map((record) => expandRecord(record, kind, inheritedSeason, team));
      const currentSeason = value.season ?? value.year ?? inheritedSeason;
      const currentTeam = value.team ?? value.club ?? team;
      const isGame =
        hasIdentifier(value.id) &&
        (kind === "game" ||
          (value.state &&
            (value.start !== undefined || value.innings || value.period !== undefined)));
      const isPlayer =
        hasIdentifier(value.id) &&
        !isGame &&
        (kind === "player" || value.firstName !== undefined || value.lastName !== undefined);
      let record =
        typeof value.series === "string"
          ? { ...policy.readSeriesFacts(value.series), ...value }
          : value;
      if (hasIdentifier(value.gameId)) {
        const facts = policy.readGameFacts({ ...value, id: String(value.gameId) }, currentSeason);
        record = { ...facts, ...record };
        addNative("game", value.gameId, facts);
      }
      if (isGame) {
        const facts = policy.readGameFacts(value, currentSeason);
        record = { ...facts, ...record };
        addNative("game", value.id, {
          ...facts,
          season: record.season ?? currentSeason,
          ...(readTeam(value.away) && { away: readTeam(value.away) }),
          ...(readTeam(value.home) && { home: readTeam(value.home) }),
          ...(value.start && { start: value.start }),
          ...(value.date && { date: value.date }),
          ...((value.doubleheader ?? record.gameNumber) && {
            gameNumber: value.doubleheader ?? record.gameNumber,
          }),
        });
      }
      if (isPlayer) {
        const facts = {
          firstName: value.firstName ?? value.facts?.firstName,
          lastName: value.lastName ?? value.facts?.lastName,
          name: typeof value.name === "string" ? value.name : undefined,
          team: currentTeam,
          season: currentSeason,
          number: value.number,
          birthdate: value.birthdate ?? value.facts?.birthdate,
        };
        addNative("player", value.id, facts);
      }
      if (value.playoffPoints)
        for (const id of Object.keys(value.playoffPoints))
          addNative("game", id, policy.readGameFacts({ id }, currentSeason));
      const expanded = {};
      for (const [field, part] of Object.entries(record)) {
        if (field === "series" && isPlainObject(part)) {
          expanded[field] = Object.fromEntries(
            Object.entries(part).map(([id, series]) => [
              id,
              { ...policy.readSeriesFacts(id), ...series },
            ]),
          );
        } else {
          const childKind =
            policy.readChildType?.(key, field) ??
            (PLAYER_FIELDS.has(field) ? "player" : GAME_FIELDS.has(field) ? "game" : null);
          expanded[field] = expandRecord(
            part,
            childKind,
            record.season ?? currentSeason,
            currentTeam,
          );
        }
      }
      return expanded;
    }
    const rootKind = isGameDocument ? "game" : matched ? "player" : null;
    const expanded = expandRecord(document, rootKind, season);
    return { document: expanded, observations: [...observations.values()], rootId };
  }

  async function invalidateFactCoverage(storage, observations, results) {
    if (
      observations.some(
        (observation, index) =>
          observation.type === "game" &&
          ((results[index].created && !Number.isInteger(observation.facts?.season)) ||
            (!results[index].created && results[index].addedFacts.includes("season"))),
      )
    )
      await storage.put(IDENTITY_COVERAGE_KEY, crypto.randomUUID());
  }

  async function registerDocument(sourceKey, { observations }) {
    let results = [];
    if (await isInternalMode(storage))
      ({ results } = await lookup.updateRegisteredFacts(observations, {
        key: sourceKey,
        rejected: 0,
        partial: true,
      }));
    else if (observations.length) results = await lookup.save(nameExistingIds(observations));
    await invalidateFactCoverage(storage, observations, results);
  }
  async function expandWithKnownFacts(key, document, prepared) {
    if (prepared.rootId && !prepared.document.season) {
      const entry = await lookup.readEntry("game", String(prepared.rootId));
      if (entry?.facts) prepared = expandDocument(key, document, entry.facts);
    }
    return prepared;
  }

  function describeDetailAnswer(key, value) {
    const url = new URL(key.slice(CACHED_ANSWER_PREFIX.length), "https://store");
    const season = Number(url.searchParams.get("season")) || value.body?.season;
    return { key: `details/${season ?? "answer"}`, document: value.body };
  }

  function describeSourceDocument(key, document) {
    return isCachedAnswerKey(key) ? describeDetailAnswer(key, document) : { key, document };
  }

  /**
   * The document as the store keeps it, with its facts, and whether registering them failed, which
   * its publication records.
   * @returns {Promise<{ document: any, failed: boolean }>}
   */
  async function prepareDocumentWrite(key, document, known = null, sourceKey = key) {
    let prepared = expandDocument(key, document, known);
    try {
      prepared = await expandWithKnownFacts(key, document, prepared);
      await registerDocument(sourceKey, prepared);
      await saveIdentityError(storage, sourceKey, 0, "failed");
      return { document: prepared.document, failed: false };
    } catch {
      await saveIdentityError(storage, sourceKey, 1, "failed").catch(() => {});
      return { document: prepared.document, failed: true };
    }
  }

  async function prepareDetailWrite(key, value) {
    const source = describeDetailAnswer(key, value);
    const prepared = await prepareDocumentWrite(source.key, source.document, null, key);
    return { document: { ...value, body: prepared.document }, failed: prepared.failed };
  }

  async function updateDocumentCoverage(transaction, key, document) {
    if (document === undefined) {
      await saveIdentitySourceProblems(transaction, key, 0, 0);
      return;
    }
    if (await isInternalMode(transaction)) {
      const source = describeSourceDocument(key, document);
      const { observations } = expandDocument(source.key, source.document);
      const saved = await lookup.updateRegisteredFacts(
        observations,
        { key, rejected: 0 },
        transaction,
      );
      await invalidateFactCoverage(transaction, observations, saved.results);
    } else await saveIdentityError(transaction, key, 0);
  }

  /**
   * @param {string} key
   * @param {any} document
   * @param {any} [previous]
   * @param {boolean} [failed] whether preparing the document failed to register its facts
   * @param {PublishCondition | null} [condition]
   */
  async function publishDocument(
    key,
    document,
    previous = undefined,
    failed = false,
    condition = null,
  ) {
    const isSuperseded = (current) =>
      isSameJson(previous, document) && !isSameJson(current, document);
    const commitDocument = (recordFailure = false) =>
      storage.transaction(async (transaction) => {
        const current = await transaction.get(key);
        if (condition && !(await condition.admits(transaction, current))) return false;
        const superseded = isSuperseded(current);
        const changed = !isSameJson(current, document);
        if (recordFailure) await saveIdentityError(transaction, key, 1, "failed");
        else await updateDocumentCoverage(transaction, key, superseded ? current : document);
        if (superseded) return false;
        if (failed) await saveIdentityError(transaction, key, 1, "failed");
        if (changed) {
          await transaction.put(key, document);
          await invalidateEvidenceSource(transaction, key, current, document);
        }
        await condition?.saveBeside(transaction);
        return changed;
      });
    try {
      return await commitDocument();
    } catch {
      return commitDocument(true);
    }
  }

  async function clearSourceEvidence(transaction, key) {
    await saveIdentityError(transaction, key, 0, "failed");
    await saveIdentitySourceProblems(transaction, key, 0, 0);
  }

  /**
   * Clears a key's counts once it holds nothing the audit checks, and says whether it did.
   * @param {string} key
   * @returns {Promise<boolean>}
   */
  async function forgetSource(key) {
    return await storage.transaction(async (transaction) => {
      if (isAuditedKey(key) && (await transaction.get(key)) !== undefined) return false;
      await clearSourceEvidence(transaction, key);
      return true;
    });
  }

  async function describeBackfillSource(key, value, phase, docs) {
    if (phase === AUDIT_PHASES.vendors)
      return isIdentityEntityKey(key) || isIdentityVendorKey(key) ? { kind: "mappings" } : null;
    if (!isSourceKey(key)) return null;
    const cached = isCachedAnswerKey(key);
    if (!cached && !isSameJson(await docs.read(key), value)) return { kind: "changed" };
    const source = describeSourceDocument(key, value);
    const prepared = await expandWithKnownFacts(
      source.key,
      source.document,
      expandDocument(source.key, source.document, cached ? null : value),
    );
    return {
      kind: "document",
      cached,
      document: cached ? { ...value, body: prepared.document } : prepared.document,
      observations: (await isInternalMode(storage))
        ? prepared.observations
        : nameExistingIds(prepared.observations),
    };
  }

  async function hasFailedSources() {
    const errors = await storage.list({
      prefix: FAILED_PREFIX,
      limit: ERROR_SCAN_LIMIT,
    });
    let retry = false;
    for (const [path] of errors) {
      const key = decodeURIComponent(path.slice(FAILED_PREFIX.length));
      if (!(await forgetSource(key).catch(() => false))) retry = true;
    }
    return retry;
  }

  const backfill = createIdentityBackfill(
    storage,
    {
      lookup,
      auditVersionOffset: policy.auditVersionOffset,
      auditPace: policy.auditPace,
      evidence: policy.evidence,
      isInternalMode,
      describeSource: describeBackfillSource,
      hasFailedSources,
      forgetSource,
      registerObservations: async (observations, source) => {
        const facts = observations.filter((observation) => observation.vendorId === undefined);
        const associations = observations.filter(
          (observation) => observation.vendorId !== undefined,
        );
        const updated = facts.length
          ? (await lookup.updateRegisteredFacts(facts, source)).results
          : [];
        const saved = associations.length ? await lookup.save(associations) : [];
        return [...updated, ...saved];
      },
    },
    now,
  );

  const readErrorCount = async () =>
    [...(await storage.list({ prefix: IDENTITY_ERROR_PREFIX })).values()].reduce(
      (total, count) => total + count,
      0,
    );

  async function readStatus() {
    const errors = await readErrorCount();
    return {
      ...(await lookup.readStatus()),
      errors,
      diagnosis: await readIdentityDiagnosis(storage, policy),
      ...(await backfill.readStatus(errors)),
      migration: (await storage.get(IDENTITY_MIGRATION_KEY)) ?? null,
    };
  }

  /** Whether the ledger covers every stored record, with nothing uncertain left to settle. */
  async function isCovered() {
    const { unmatched, disputed } = await lookup.readStatus();
    const { checks } = await backfill.readStatus(await readErrorCount());
    return checks.verified && unmatched === 0 && disputed === 0;
  }

  /**
   * @param {object} move
   * @param {any} move.storage the store's storage, opening the records kept encrypted
   * @param {"vendor" | "internal"} move.target
   * @param {import("./identity-migration.js").StoreRecordRename[]} move.rules
   * @param {string | null} move.release the commit the Worker was built from
   */
  const moveStoreIds = ({ storage: openedStorage, target, rules, release }) =>
    migrateStoreIds(openedStorage, {
      league: policy.league,
      vendor: policy.vendor,
      formerVendors: policy.formerVendors ?? [],
      target,
      rules,
      release,
      isCovered,
      now,
    });

  return {
    addDocumentFacts: (/** @type {string} */ key, /** @type {any} */ document) =>
      expandDocument(key, document).document,
    prepareDocumentWrite,
    prepareDetailWrite,
    publishDocument,
    isEvidenceSource,
    invalidateEvidenceSource,
    writeEvidenceSource,
    noteEvidenceWriter,
    forgetSource,
    backfill: backfill.backfill,
    backfillWhenDue: backfill.backfillWhenDue,
    lookup,
    recordIds: createRecordIds(lookup, policy.vendor, policy.formerVendors),
    readStatus,
    migrateStoreIds: moveStoreIds,
  };
}
