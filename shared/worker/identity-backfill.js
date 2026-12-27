// Resumable identity work with independent writer versions and a conservative storage-work allowance.
import { isSameJson } from "../page/compare.js";
import {
  IDENTITY_CANDIDATE_PREFIX,
  IDENTITY_CANDIDATE_END,
  isIdentityEntityKey,
  isRetiredIdentityRecord,
  readIdentityCountDocument,
  IDENTITY_PREFIX,
  IDENTITY_PREFIX_END,
  IDENTITY_COVERAGE_KEY,
  IDENTITY_BACKFILL_KEY,
  IDENTITY_EVIDENCE_REVISION_KEY,
  IDENTITY_WORK_KEY,
  IDENTITY_ERROR_PREFIX,
  saveIdentitySourceProblems,
  saveIdentityError,
} from "./identity.js";

export const IDENTITY_AUDIT_VERSION = 5;
export const IDENTITY_WORK_PER_RUN = 20;
export const IDENTITY_WORK_PER_DAY = 10_000;
export const IDENTITY_WORK_INTERVAL_MS = 60_000;
export const EVIDENCE_READ_LIMIT = IDENTITY_WORK_PER_RUN / 2;
export const EVIDENCE_SOURCE_LIMIT = 32;
export const EVIDENCE_ALLOWANCE_CEILING = IDENTITY_WORK_PER_DAY / 10;
const DAY_MS = 24 * 60 * 60 * 1000;
const RETRY_DELAY_MS = 60_000;
const MAX_RETRY_MS = 60 * 60 * 1000;
export const AUDIT_PHASES = { documents: "documents", facts: "facts", vendors: "vendors" };
const AUDIT_STAGES = { native: "native", done: "done" };

const createProgress = (coverageRevision = null, version = IDENTITY_AUDIT_VERSION) => ({
  version,
  cursor: "",
  checkedDocuments: 0,
  complete: false,
  phase: AUDIT_PHASES.documents,
  missingEntries: 0,
  nativeMissingEntries: 0,
  missingFacts: 0,
  conflicts: 0,
  coverageRevision,
  pending: null,
});

const readOptionalCount = (value) => (Number.isSafeInteger(value) && value >= 0 ? value : null);

const chooseWorkAllowance = (previous, at) => {
  const day = Math.floor(at / DAY_MS);
  return previous?.day >= day ? previous : { day, used: 0, nextAt: 0 };
};

/** @typedef {{ perRun: number, perDay: number }} WorkPace the units a step reserves, and a day's */

/** @type {WorkPace} */
export const AUDIT_PACE = { perRun: IDENTITY_WORK_PER_RUN, perDay: IDENTITY_WORK_PER_DAY };
/** @type {WorkPace} */
const EVIDENCE_PACE = { perRun: IDENTITY_WORK_PER_RUN, perDay: EVIDENCE_ALLOWANCE_CEILING };

const canReserveWork = (budget, at, pace) =>
  !(budget.nextAt > at || budget.used + pace.perRun > pace.perDay);

function describeWorkReservation(budget, at, pace) {
  return {
    day: budget.day,
    used: budget.used + pace.perRun,
    nextAt: at + IDENTITY_WORK_INTERVAL_MS,
  };
}

function describeWorkAllowance(previous, at, pace) {
  const allowance = chooseWorkAllowance(previous, at);
  const resetsAt = (allowance.day + 1) * DAY_MS;
  const nextDay = allowance.used + pace.perRun > pace.perDay;
  return {
    perRun: pace.perRun,
    dailyLimit: pace.perDay,
    minimumIntervalMs: IDENTITY_WORK_INTERVAL_MS,
    reserved: readOptionalCount(allowance.used),
    remaining: readOptionalCount(Math.max(0, pace.perDay - allowance.used)),
    resetsAt: readOptionalCount(resetsAt),
    lastReservedAt: readOptionalCount(previous?.nextAt - IDENTITY_WORK_INTERVAL_MS),
    nextReservationAt: readOptionalCount(
      Math.max(at, nextDay ? resetsAt : Math.min(allowance.nextAt, resetsAt)),
    ),
  };
}

function describeCheckpoint(progress, current) {
  const pending = progress?.pending;
  return {
    current,
    phase: Object.values(AUDIT_PHASES).includes(progress?.phase) ? progress.phase : null,
    stage: Object.values(AUDIT_STAGES).includes(pending?.stage) ? pending.stage : null,
    offset: readOptionalCount(pending?.offset),
    savedAt: readOptionalCount(progress?.savedAt),
    retryAfter: current && progress?.complete ? readOptionalCount(progress.retryAfter) : null,
  };
}

const countMissingNatives = (pending) => pending.nativeMissingEntries ?? 0;

/** @typedef {{get: (key: string) => Promise<any>, list: (options: any) => Promise<Map<string, any>>}} EvidenceReader */
/** @typedef {(reader: EvidenceReader, after: any, at: number) => Promise<any>} EvidenceCohort */
/** @typedef {(reason: string, at: number) => any} EvidenceUnavailable */
/**
 * @typedef {object} EvidencePolicy
 * @property {EvidenceCohort} read
 * @property {EvidenceUnavailable} unavailable
 * @property {number} [version]
 * @property {number} [limit]
 * @property {(key: string) => boolean | Promise<boolean>} [isSourceKey]
 * @property {(key: string, value: any, at: number) => any} [readSourceValue]
 */

/**
 * @param {any} storage
 * @param {{ lookup: any, auditVersionOffset?: number, auditPace?: WorkPace, evidence?: EvidencePolicy, isInternalMode: (reader: any) => Promise<boolean>, describeSource: (key: string, value: any, phase: string, docs: any) => Promise<any>, hasFailedSources: () => Promise<boolean>, forgetSource: (key: string) => Promise<boolean>, registerObservations: (observations: any[], source: import("./identity.js").IdentitySource) => Promise<any[]> }} options
 * @param {() => number} now
 */
export function createIdentityBackfill(storage, options, now) {
  const {
    lookup,
    isInternalMode,
    describeSource,
    hasFailedSources,
    forgetSource,
    registerObservations,
    auditPace = AUDIT_PACE,
  } = options;

  const auditVersion = IDENTITY_AUDIT_VERSION + Math.max(0, options.auditVersionOffset ?? 0);

  async function readCurrentProgress() {
    const previous = await storage.get(IDENTITY_BACKFILL_KEY);
    const coverageRevision = (await storage.get(IDENTITY_COVERAGE_KEY)) ?? null;
    const progress =
      previous?.version === auditVersion && (previous.coverageRevision ?? null) === coverageRevision
        ? { ...createProgress(coverageRevision, auditVersion), ...structuredClone(previous) }
        : createProgress(coverageRevision, auditVersion);
    return { previous, progress };
  }

  async function saveProgress(previous, progress, isActive) {
    if (!isActive()) return;
    await storage.transaction(async (transaction) => {
      const latest = await transaction.get(IDENTITY_BACKFILL_KEY);
      if (!isActive() || !isSameJson(latest, previous)) return;
      await transaction.put(IDENTITY_BACKFILL_KEY, { ...progress, savedAt: now() });
    });
  }

  async function reserveWork(isActive) {
    const at = now();
    return storage.transaction(async (transaction) => {
      if (!isActive()) return false;
      const previous = await transaction.get(IDENTITY_WORK_KEY);
      const budget = chooseWorkAllowance(previous, at);
      if (!canReserveWork(budget, at, auditPace)) return false;
      await transaction.put(IDENTITY_WORK_KEY, describeWorkReservation(budget, at, auditPace));
      return true;
    });
  }

  async function registerNativeBatch(source, pending, work) {
    const batch = source.observations.slice(pending.offset, pending.offset + work.remaining);
    work.remaining -= Math.max(1, batch.length);
    if (batch.length) {
      const results = await registerObservations(batch, {
        key: pending.key,
        rejected: countMissingNatives(pending),
        unregistered: countMissingNatives(pending),
        partial: true,
      });
      pending.nativeMissingEntries =
        countMissingNatives(pending) + results.filter((result) => result.missing).length;
    }
    pending.offset += batch.length;
    if (pending.offset >= source.observations.length) pending.stage = AUDIT_STAGES.done;
  }

  async function checkNativeBatch(source, pending, work) {
    const batch = source.observations.slice(pending.offset, pending.offset + work.remaining);
    work.remaining -= Math.max(1, batch.length);
    for (const observation of batch) {
      const entry =
        observation.type === "game"
          ? await lookup.readEntry(observation.type, observation.internalId)
          : null;
      const missing =
        observation.vendorId === undefined
          ? !(await lookup.recordRegistrationCheck(
              observation.type,
              observation.vendor,
              observation.internalId,
              {
                key: pending.key,
                rejected: countMissingNatives(pending),
                unregistered: countMissingNatives(pending),
                partial: true,
              },
            ))
          : (await lookup.read(observation.type, observation.vendor, observation.vendorId)) !==
            observation.internalId;
      if (missing) {
        pending.missingEntries += 1;
        if (observation.vendorId === undefined)
          pending.nativeMissingEntries = countMissingNatives(pending) + 1;
      }
      if (observation.type === "game" && !Number.isInteger(entry?.facts?.season))
        pending.missingFacts += 1;
    }
    pending.offset += batch.length;
    if (pending.offset >= source.observations.length) pending.stage = AUDIT_STAGES.done;
  }

  async function checkMappingBatch(key, value, pending, work) {
    const isEntity = isIdentityEntityKey(key);
    if (isEntity && pending.offset === 0) await lookup.indexCandidate(value.type, value.id);
    const vendors = isEntity ? Object.keys(value.vendors).sort() : null;
    const batch = vendors?.slice(pending.offset, pending.offset + work.remaining) ?? null;
    const consumed = Math.max(1, batch?.length ?? 1);
    work.remaining -= consumed;
    pending.conflicts += await lookup.countMappingConflicts(key, batch);
    pending.offset += consumed;
    if (!vendors || pending.offset >= vendors.length) pending.stage = AUDIT_STAGES.done;
  }

  async function advanceSource(docs, key, value, source, progress, work, isActive) {
    if (progress.pending?.key !== key) {
      progress.pending = {
        key,
        offset: 0,
        stage: AUDIT_STAGES.native,
        missingEntries: 0,
        nativeMissingEntries: 0,
        missingFacts: 0,
        conflicts: 0,
      };
    }
    const pending = progress.pending;
    while (work.remaining && pending.stage !== AUDIT_STAGES.done && isActive()) {
      if (source.kind === "mappings") await checkMappingBatch(key, value, pending, work);
      else if (progress.phase === AUDIT_PHASES.facts) await checkNativeBatch(source, pending, work);
      else await registerNativeBatch(source, pending, work);
    }
    if (!isActive() || pending.stage !== AUDIT_STAGES.done) return false;
    const latest = await storage.get(key);
    let published = isSameJson(latest, value);
    if (published && source.kind === "document" && !isSameJson(source.document, value)) {
      const matched = source.cached
        ? await storage.transaction(async (transaction) => {
            const current = await transaction.get(key);
            if (!isActive() || !isSameJson(current, value)) return false;
            await transaction.put(key, source.document);
            return true;
          })
        : await docs.replaceIfUnchanged(key, value, source.document);
      published = matched;
    }
    if (!isActive()) return false;
    const expected = source.kind === "document" ? source.document : value;
    const finalized =
      published &&
      (await storage.transaction(async (transaction) => {
        if (!isActive() || !isSameJson(await transaction.get(key), expected)) return false;
        if (source.kind !== "mappings") {
          if (await isInternalMode(transaction))
            await saveIdentitySourceProblems(
              transaction,
              key,
              countMissingNatives(pending),
              countMissingNatives(pending),
            );
          else await saveIdentityError(transaction, key, countMissingNatives(pending));
        }
        return true;
      }));
    if (!finalized) {
      await forgetSource(key);
      progress.pending = null;
      return false;
    }
    if (progress.phase !== AUDIT_PHASES.facts) await saveIdentityError(storage, key, 0, "failed");
    progress.missingEntries += pending.missingEntries;
    if (progress.phase === AUDIT_PHASES.facts)
      progress.nativeMissingEntries += countMissingNatives(pending);
    progress.missingFacts += pending.missingFacts;
    progress.conflicts += pending.conflicts;
    return true;
  }

  async function dropStaleRecord(key) {
    if (isRetiredIdentityRecord(key)) {
      await storage.delete(key);
      return;
    }
    const documentKey = readIdentityCountDocument(key);
    if (documentKey !== null) await forgetSource(documentKey);
  }

  async function finishPhase(progress) {
    progress.cursor = "";
    progress.pending = null;
    if (progress.phase === AUDIT_PHASES.documents) {
      progress.phase = AUDIT_PHASES.facts;
    } else if (progress.phase === AUDIT_PHASES.facts) progress.phase = AUDIT_PHASES.vendors;
    else {
      progress.complete = true;
      if (progress.recoveryAttempt && (await hasFailedSources()))
        progress.retryAfter =
          now() +
          Math.min(MAX_RETRY_MS, RETRY_DELAY_MS * 2 ** Math.min(progress.recoveryAttempt - 1, 6));
    }
  }

  async function readDueProgress() {
    const current = await readCurrentProgress();
    const progress = current.progress;
    if (!progress.complete) return current;
    if (progress.retryAfter > now() || !(await hasFailedSources())) return null;
    return {
      ...current,
      progress: {
        ...createProgress(progress.coverageRevision, auditVersion),
        recoveryAttempt: (progress.recoveryAttempt ?? 0) + 1,
      },
    };
  }

  async function backfill(docs, isActive = () => true, currentProgress = null) {
    if (!isActive()) return;
    const current = currentProgress ?? (await readDueProgress());
    if (!current) return;
    const { previous, progress } = current;
    const work = { remaining: auditPace.perRun };
    while (work.remaining && isActive()) {
      const pendingKey = progress.pending?.key;
      const entries = pendingKey
        ? new Map([[pendingKey, await storage.get(pendingKey)]])
        : await storage.list({ prefix: "", startAfter: progress.cursor, limit: 1 });
      work.remaining -= 1;
      if (!isActive()) return;
      if (!entries.size) {
        await finishPhase(progress);
        break;
      }
      const [key, value] = [...entries][0];
      if (key.startsWith(IDENTITY_CANDIDATE_PREFIX)) {
        progress.cursor = IDENTITY_CANDIDATE_END;
        progress.pending = null;
        continue;
      }
      if (progress.phase !== AUDIT_PHASES.vendors && key.startsWith(IDENTITY_PREFIX)) {
        progress.cursor = IDENTITY_PREFIX_END;
        progress.pending = null;
        continue;
      }
      if (!work.remaining) break;
      let done = true;
      try {
        if (progress.phase === AUDIT_PHASES.vendors) await dropStaleRecord(key);
        const source =
          value === undefined ? null : await describeSource(key, value, progress.phase, docs);
        if (source?.kind === "changed") {
          progress.pending = null;
          done = false;
        } else if (source)
          done = await advanceSource(docs, key, value, source, progress, work, isActive);
      } catch {
        if (!isActive()) return;
        await saveIdentityError(storage, key, 1, "failed").catch(() => {});
      }
      if (!isActive()) return;
      if (!done) break;
      progress.pending = null;
      progress.cursor = key;
      progress.checkedDocuments += 1;
    }
    await saveProgress(previous, progress, isActive);
  }

  const evidenceLimit = options.evidence?.limit ?? EVIDENCE_SOURCE_LIMIT;

  /** The revision of the evidence policy's inputs, and whether saved progress was made on it. */
  async function readEvidenceRevision(reader, progress) {
    const generation = options.evidence?.isSourceKey
      ? ((await reader.get(IDENTITY_EVIDENCE_REVISION_KEY)) ?? null)
      : null;
    const compatible =
      (progress?.evidenceVersion ?? 0) === (options.evidence?.version ?? 0) &&
      (progress?.evidenceGeneration ?? null) === generation;
    return { generation, compatible };
  }

  async function readEvidenceAdmission(transaction, isActive, at) {
    let progress = await transaction.get(IDENTITY_BACKFILL_KEY);
    const revision = (await transaction.get(IDENTITY_COVERAGE_KEY)) ?? null;
    if (
      !isActive() ||
      !progress?.complete ||
      progress.version !== auditVersion ||
      (progress.coverageRevision ?? null) !== revision ||
      [progress.missingEntries ?? 0, progress.missingFacts ?? 0, progress.conflicts ?? 0].some(
        (value) => readOptionalCount(value) !== 0,
      ) ||
      (await isInternalMode(transaction))
    )
      return null;
    if ((await transaction.list({ prefix: IDENTITY_ERROR_PREFIX, limit: 1 })).size) return null;
    const { generation, compatible } = await readEvidenceRevision(transaction, progress);
    if (!compatible)
      progress = {
        ...progress,
        evidenceCursor: "",
        evidenceSources: 0,
        evidenceDone: false,
        evidence: undefined,
      };
    if (progress.evidenceDone) return null;
    const seen = progress.evidenceSources ?? 0;
    if (
      !Number.isSafeInteger(evidenceLimit) ||
      evidenceLimit < 1 ||
      !Number.isSafeInteger(seen) ||
      seen < 0 ||
      seen >= evidenceLimit
    )
      return null;
    const previous = await transaction.get(IDENTITY_WORK_KEY);
    if (
      previous &&
      (!Number.isSafeInteger(previous.day) ||
        previous.day < 0 ||
        previous.day > Math.floor(at / DAY_MS))
    )
      return null;
    const budget = chooseWorkAllowance(previous, at);
    if (
      !Number.isSafeInteger(budget.used) ||
      budget.used < 0 ||
      !Number.isFinite(budget.nextAt) ||
      budget.nextAt < 0 ||
      !canReserveWork(budget, at, EVIDENCE_PACE)
    )
      return null;
    return { progress, seen, budget, generation };
  }

  function createEvidenceReader(transaction) {
    let remaining = EVIDENCE_READ_LIMIT;
    const consume = (count) => {
      if (!Number.isSafeInteger(count) || count < 1 || remaining < count)
        throw new RangeError("Evidence read limit");
      remaining -= count;
    };
    const reader = {
      get: async (name) => {
        consume(1);
        return transaction.get(name);
      },
      list: async (query) => {
        consume(query.limit);
        return transaction.list(query);
      },
    };
    return reader;
  }

  /** @param {any} transaction @param {any} after @param {number} at @param {EvidencePolicy} policy */
  async function readEvidenceResult(transaction, after, at, policy) {
    try {
      const result = await policy.read(createEvidenceReader(transaction), after, at);
      if (
        !result ||
        typeof result.done !== "boolean" ||
        !result.receipt ||
        typeof result.receipt !== "object"
      )
        throw new TypeError("Invalid evidence result");
      return result;
    } catch {
      return { done: true, receipt: policy.unavailable("evidence_read_failed", at) };
    }
  }

  async function collectEvidenceWhenIdle(isActive) {
    const policy = options.evidence;
    if (!policy || !isActive()) return;
    const at = now();
    await storage.transaction(async (transaction) => {
      const admitted = await readEvidenceAdmission(transaction, isActive, at);
      if (!admitted) return;
      const { progress, seen, budget, generation } = admitted;
      await transaction.put(IDENTITY_WORK_KEY, describeWorkReservation(budget, at, EVIDENCE_PACE));
      const result = await readEvidenceResult(
        transaction,
        progress.evidenceCursor ?? "",
        at,
        policy,
      );
      if (!isActive()) return;
      const sources = seen + 1;
      await transaction.put(IDENTITY_BACKFILL_KEY, {
        ...progress,
        evidenceCursor: result.cursor ?? progress.evidenceCursor ?? "",
        evidenceSources: sources,
        evidenceDone: result.done || sources >= evidenceLimit,
        evidenceVersion: policy.version ?? 0,
        evidenceGeneration: generation,
        evidence:
          !result.done && sources >= evidenceLimit
            ? {
                ...result.receipt,
                reason: "evidence_source_limit",
                truncated: true,
                populationComplete: false,
              }
            : result.receipt,
      });
    });
  }

  async function readStatus(errors) {
    const policy = options.evidence;
    const progress = await storage.get(IDENTITY_BACKFILL_KEY);
    const coverageRevision = (await storage.get(IDENTITY_COVERAGE_KEY)) ?? null;
    const current =
      progress?.version === auditVersion &&
      (progress?.coverageRevision ?? null) === coverageRevision;
    const complete = !!progress?.complete && current;
    const evidenceCurrent = current && (await readEvidenceRevision(storage, progress)).compatible;
    const allowance = await storage.get(IDENTITY_WORK_KEY);
    const verified =
      complete &&
      !progress.missingEntries &&
      !progress.missingFacts &&
      !progress.conflicts &&
      !errors;
    const isSearchingEvidence =
      !!policy && verified && !(evidenceCurrent && progress.evidenceDone === true);
    return {
      checks: {
        verified,
        missingEntries: progress?.missingEntries ?? 0,
        missingFacts: progress?.missingFacts ?? 0,
        competingMappings: progress?.conflicts ?? 0,
      },
      backfill: {
        complete,
        checkedDocuments: progress?.checkedDocuments ?? 0,
        checkpoint: describeCheckpoint(progress, current),
        allowance: describeWorkAllowance(
          allowance,
          now(),
          isSearchingEvidence ? EVIDENCE_PACE : auditPace,
        ),
      },
      ...(policy && {
        evidence: evidenceCurrent
          ? (progress?.evidence ?? policy.unavailable("not_examined", now()))
          : policy.unavailable(current ? "evidence_inputs_changed" : "audit_obsolete", now()),
        evidenceSearch: current
          ? {
              attempts: evidenceCurrent ? readOptionalCount(progress?.evidenceSources ?? 0) : 0,
              limit: evidenceLimit,
              stopped: evidenceCurrent && progress?.evidenceDone === true,
              populationComplete:
                evidenceCurrent && progress?.evidence?.populationComplete === true,
            }
          : null,
      }),
    };
  }

  return {
    backfill,
    backfillWhenDue: async (docs, isActive = () => true) => {
      if (!isActive()) return;
      const current = await readDueProgress();
      if (!current) {
        await collectEvidenceWhenIdle(isActive);
        return;
      }
      if (isActive() && (await reserveWork(isActive))) await backfill(docs, isActive, current);
    },
    readStatus,
  };
}
