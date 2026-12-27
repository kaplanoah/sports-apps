import { sortKeysDeeply } from "../../../../shared/page/json-shape.js";
import { readCurrentSeason } from "../../../../shared/worker/store-reads.js";
import { createIdentityLookup } from "../../../../shared/worker/identity.js";
import { hashTextInFull } from "../../../../shared/worker/hash-text.js";
import { nameFeedKey, nameStoredFeedKey } from "../../../../shared/worker/feed-keeper.js";
import { CURRENT_SEASON_PATH } from "../../../../shared/page/store-path.js";
import { LAST_SEASON } from "../../../../shared/worker/seasons.js";
import { FIRST_SEASON, SEASON_PARAM } from "./mlb.js";
import { listMlbRequests } from "./adapters/feed-requests.js";
import { ROTATION_KEY_PREFIX } from "./adapters/rotations.js";
import { readScheduleRevision, isScheduleRevisionKey } from "./season-updater.js";
import {
  classifyCandidate,
  EVIDENCE_CLASSIFICATIONS,
  EVIDENCE_REASONS,
  EVIDENCE_FACT_FIELDS,
} from "./identity-evidence-classification.js";
import {
  readCatalog,
  readCatalogStarters,
  readIndependentEvidence,
  readRotationScope,
  MAX_ROTATION_ROWS,
  MAX_SEASON_STARTERS,
} from "./adapters/identity-evidence.js";

export const EVIDENCE_VERSION = 3;
export const MAX_EVIDENCE_ROTATIONS = 1000;
const FEED_PREFIX = nameStoredFeedKey("");
const INVENTORY_BATCH = 5;
const ASSOCIATION_BATCH = 4;
const CATALOG_BATCH = 3;
const YEAR_COUNT = LAST_SEASON - FIRST_SEASON + 1;
const MAX_NUMBERS = MAX_EVIDENCE_ROTATIONS * MAX_ROTATION_ROWS + YEAR_COUNT * MAX_SEASON_STARTERS;
export const EVIDENCE_POPULATION_LIMIT =
  2 * (MAX_EVIDENCE_ROTATIONS + YEAR_COUNT) +
  MAX_NUMBERS * (1 + Math.ceil(YEAR_COUNT / CATALOG_BATCH)) +
  1;
const STAGES = new Set(["inventory", "starters", "associations", "catalogs", "done"]);
const LOCAL_REASONS = {
  associationMismatch: "association_mismatch",
  associationProblem: "association_problem",
  retainedFactsUnverified: "retained_facts_unverified",
};
const GROUP_REASONS = new Set([
  ...Object.values(EVIDENCE_REASONS),
  ...Object.values(LOCAL_REASONS),
]);
const COUNT_NAMES = [
  "rotations",
  "numbers",
  "unnamedStarts",
  "rotationsExamined",
  "visited",
  "selected",
  "examined",
  "absent",
  "coherent",
  "inconsistent",
  "excluded",
  "unresolved",
  "invalidRotations",
];
let catalogKeys;

function listCatalogKeys() {
  catalogKeys ??= Promise.all(
    Array.from({ length: YEAR_COUNT }, async (_, offset) =>
      nameStoredFeedKey(
        await nameFeedKey("seasonGames", listMlbRequests(FIRST_SEASON + offset, 0).seasonGames),
      ),
    ),
  ).then((keys) => new Set(keys));
  return catalogKeys;
}

/** @param {string} key */
export async function isEvidenceSourceKey(key) {
  if (
    key.startsWith(ROTATION_KEY_PREFIX) ||
    key === CURRENT_SEASON_PATH ||
    isScheduleRevisionKey(key)
  )
    return true;
  return key.startsWith(FEED_PREFIX) && (await listCatalogKeys()).has(key);
}

/** @param {string} key @param {any} value @param {number} at */
export function readEvidenceSourceValue(key, value, at) {
  if (!key.startsWith(FEED_PREFIX)) return value;
  const captured = value?.answer?.at;
  return {
    data: value?.answer?.data ?? null,
    usable:
      value?.failedAt === undefined && Number.isFinite(captured) && captured >= 0 && captured <= at,
  };
}

/** @param {string} reason @param {number} at @param {any} [scope] */
export const describeUnavailableEvidence = (reason, at, scope = {}) => ({
  available: false,
  reason,
  observedAt: at,
  selected: 0,
  examined: 0,
  unexamined: null,
  unresolved: null,
  populationComplete: false,
  scopeVerified: false,
  acceptanceEstablished: false,
  ...scope,
});

function createCensus() {
  return {
    version: EVIDENCE_VERSION,
    stage: "inventory",
    after: "",
    current: null,
    years: [],
    inventoryDigest: "",
    examinedDigest: "",
    counts: Object.fromEntries(COUNT_NAMES.map((name) => [name, 0])),
    availableYears: [],
    unavailableYears: [],
    starterYears: [],
    unavailableStarterYears: [],
    pendingStarterYears: [],
    groups: [],
    source: null,
    pending: null,
  };
}

const isYear = SEASON_PARAM.isSeason;
const isOffset = (value) => Number.isSafeInteger(value) && value >= 0;
const isDigest = (value) => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
const FACT_FIELDS = new Set(EVIDENCE_FACT_FIELDS);
const isOutcome = (value) =>
  value &&
  Object.values(EVIDENCE_CLASSIFICATIONS).includes(value.classification) &&
  (value.reason === undefined || GROUP_REASONS.has(value.reason)) &&
  [value.unresolvedFields, value.missingRetainedFields, value.inconsistentFields].every(
    (fields) =>
      fields === undefined ||
      (Array.isArray(fields) &&
        fields.length <= FACT_FIELDS.size &&
        fields.every((field) => FACT_FIELDS.has(field))),
  );
function isYearList(value) {
  return (
    Array.isArray(value) &&
    value.length <= YEAR_COUNT &&
    value.every(isYear) &&
    new Set(value).size === value.length
  );
}

const isInventorying = (state) => state.stage === "inventory" || state.stage === "starters";

function hasConsistentCounts(state) {
  const counts = state.counts;
  if (
    !COUNT_NAMES.every((name) => isOffset(counts?.[name])) ||
    counts.rotations > MAX_EVIDENCE_ROTATIONS ||
    counts.numbers > MAX_NUMBERS ||
    counts.rotationsExamined > counts.rotations ||
    counts.absent + counts.selected !== counts.visited ||
    counts.selected !== counts.examined + (state.pending === null ? 0 : 1) ||
    (!isInventorying(state) && counts.visited > counts.numbers)
  )
    return false;
  if (
    !Array.isArray(state.groups) ||
    state.groups.length > Object.keys(EVIDENCE_REASONS).length + 4 ||
    !state.groups.every(
      (group) =>
        Object.values(EVIDENCE_CLASSIFICATIONS).includes(group.classification) &&
        (group.reason === null || GROUP_REASONS.has(group.reason)) &&
        isOffset(group.count) &&
        group.count > 0,
    )
  )
    return false;
  const countGroups = (predicate) =>
    state.groups.filter(predicate).reduce((total, group) => total + group.count, 0);
  return (
    countGroups(() => true) === counts.examined &&
    countGroups((group) => group.classification === EVIDENCE_CLASSIFICATIONS.coherent) ===
      counts.coherent &&
    countGroups((group) => group.classification === EVIDENCE_CLASSIFICATIONS.inconsistent) ===
      counts.inconsistent &&
    countGroups((group) => group.classification === EVIDENCE_CLASSIFICATIONS.excluded) ===
      counts.excluded &&
    countGroups(
      (group) =>
        group.classification === EVIDENCE_CLASSIFICATIONS.unresolved ||
        group.reason === LOCAL_REASONS.retainedFactsUnverified,
    ) === counts.unresolved
  );
}

function isSourceCursor(value, starterYears) {
  return (
    value === null ||
    ((value?.year === null
      ? typeof value.key === "string" && value.key.startsWith(ROTATION_KEY_PREFIX)
      : value?.key === null && starterYears.includes(value.year)) &&
      isOffset(value.offset) &&
      isDigest(value.digest))
  );
}

function isPendingCursor(value, years) {
  return (
    value === null ||
    (typeof value?.id === "string" &&
      /^[1-9][0-9]{0,15}$/.test(value.id) &&
      isOffset(value.yearOffset) &&
      value.yearOffset <= years.length &&
      isDigest(value.associationDigest) &&
      (value.factsDigest === null || isDigest(value.factsDigest)) &&
      typeof value.conflict === "boolean" &&
      (value.chosen === null ||
        (isDigest(value.chosen?.signature) && isOutcome(value.chosen.outcome))))
  );
}

function isCensus(value) {
  if (
    value?.version !== EVIDENCE_VERSION ||
    !STAGES.has(value.stage) ||
    !isYear(value.current) ||
    !isYearList(value.years) ||
    !isYearList(value.availableYears) ||
    !isYearList(value.unavailableYears) ||
    !isYearList(value.starterYears) ||
    !isYearList(value.unavailableStarterYears) ||
    !isYearList(value.pendingStarterYears) ||
    !value.years.includes(value.current) ||
    ![...value.availableYears, ...value.unavailableYears, ...value.starterYears].every((year) =>
      value.years.includes(year),
    ) ||
    ![...value.unavailableStarterYears, ...value.pendingStarterYears].every((year) =>
      value.starterYears.includes(year),
    ) ||
    typeof value.after !== "string" ||
    (value.after && !value.after.startsWith(ROTATION_KEY_PREFIX)) ||
    !(value.inventoryDigest === "" || isDigest(value.inventoryDigest)) ||
    !(value.examinedDigest === "" || isDigest(value.examinedDigest)) ||
    !isSourceCursor(value.source, value.starterYears) ||
    !isPendingCursor(value.pending, value.years) ||
    !hasConsistentCounts(value)
  )
    return false;
  if (isInventorying(value) || value.stage === "done")
    return value.source === null && value.pending === null;
  if (value.stage === "catalogs") return value.source !== null && value.pending !== null;
  return value.pending === null;
}

const addYears = (years, added) => [...new Set([...years, ...added])].sort((a, b) => a - b);
const readValueDigest = (value) => hashTextInFull(JSON.stringify(sortKeysDeeply(value)));
const readDigest = (key, value) => readValueDigest([key, value]);
const appendDigest = (previous, key, value) => readValueDigest([previous, key, value]);

function describeCensus(state, at) {
  const counts = state.counts;
  const inventoryComplete = !isInventorying(state);
  const inventoryUsable =
    inventoryComplete && !counts.invalidRotations && !state.unavailableStarterYears.length;
  const complete =
    state.stage === "done" &&
    inventoryUsable &&
    counts.rotationsExamined === counts.rotations &&
    counts.visited === counts.numbers &&
    counts.selected === counts.examined;
  const verified =
    complete &&
    counts.numbers > 0 &&
    counts.unresolved === 0 &&
    counts.inconsistent === 0 &&
    counts.excluded === 0;
  return {
    available: true,
    observedAt: at,
    scope: "retained_starter_number_memberships",
    phase: state.stage,
    rotationsInventoried: counts.rotations,
    rotationDocuments: inventoryComplete ? counts.rotations : null,
    rotationsExamined: counts.rotationsExamined,
    populationTotal: inventoryUsable ? counts.numbers : null,
    unnamedStarts: inventoryUsable ? counts.unnamedStarts : null,
    visited: counts.visited,
    selected: counts.selected,
    examined: counts.examined,
    absentAssociations: counts.absent,
    unexamined: inventoryUsable ? counts.numbers - counts.visited : null,
    pendingAssociations: counts.selected - counts.examined,
    coherent: counts.coherent,
    inconsistent: counts.inconsistent,
    excluded: counts.excluded,
    observedUnresolved: counts.unresolved,
    unresolved: complete ? counts.unresolved : null,
    invalidRotations: counts.invalidRotations,
    populationComplete: complete,
    scopeVerified: verified,
    acceptanceEstablished: false,
    reason:
      state.stage !== "done"
        ? "verification_pending"
        : counts.invalidRotations
          ? "rotation_evidence_unavailable"
          : state.unavailableStarterYears.length
            ? "starter_catalog_unavailable"
            : counts.unresolved
              ? "unresolved_associations"
              : counts.inconsistent
                ? "inconsistent_associations"
                : counts.excluded
                  ? "excluded_competition"
                  : verified
                    ? "retained_scope_verified"
                    : "no_retained_starter_numbers",
    groups: state.groups,
    source: {
      sport: 1,
      requestedYears: state.years,
      availableYears: state.availableYears,
      unavailableYears: state.unavailableYears,
      starterYears: state.starterYears,
      unavailableStarterYears: state.unavailableStarterYears,
      freshness: "retained_not_refetched",
    },
  };
}

function recordOutcome(state, outcome) {
  const counts = state.counts;
  counts.examined++;
  const uncertain =
    outcome.classification === EVIDENCE_CLASSIFICATIONS.unresolved ||
    outcome.unresolvedFields?.length ||
    outcome.missingRetainedFields?.length;
  if (uncertain) counts.unresolved++;
  if (outcome.classification === EVIDENCE_CLASSIFICATIONS.coherent) counts.coherent++;
  if (outcome.classification === EVIDENCE_CLASSIFICATIONS.inconsistent) counts.inconsistent++;
  if (outcome.classification === EVIDENCE_CLASSIFICATIONS.excluded) counts.excluded++;
  const reason = outcome.reason ?? (uncertain ? LOCAL_REASONS.retainedFactsUnverified : null);
  const group = state.groups.find(
    (row) => row.classification === outcome.classification && row.reason === reason,
  );
  if (group) group.count++;
  else state.groups.push({ classification: outcome.classification, reason, count: 1 });
}

async function inventoryRotations(reader, state) {
  const current = await readCurrentSeason((key) => reader.get(key));
  if (!isYear(current) || (state.current !== null && state.current !== current))
    return "current_season_unavailable";
  state.current = current;
  state.years = addYears(state.years, [current]);
  const rows = await reader.list({
    prefix: ROTATION_KEY_PREFIX,
    ...(state.after && { startAfter: state.after }),
    limit: INVENTORY_BATCH,
  });
  for (const [key, value] of rows) {
    if (state.counts.rotations >= MAX_EVIDENCE_ROTATIONS) return "rotation_population_limit";
    state.inventoryDigest = await appendDigest(state.inventoryDigest, key, value);
    state.counts.rotations++;
    const scope = readRotationScope(key, value);
    if (!scope || scope.season > current) state.counts.invalidRotations++;
    else {
      state.counts.numbers += scope.ids.length;
      state.years = addYears(state.years, [scope.season, Math.min(scope.season + 1, current)]);
      state.starterYears = addYears(state.starterYears, [scope.season]);
    }
    state.after = key;
  }
  if (rows.size < INVENTORY_BATCH) {
    state.stage = "starters";
    state.pendingStarterYears = [...state.starterYears];
    state.after = "";
  }
  return null;
}

async function readYearCatalog(reader, year, at) {
  const requestPath = listMlbRequests(year, at).seasonGames;
  const key = nameStoredFeedKey(await nameFeedKey("seasonGames", requestPath));
  const catalog = readCatalog(await reader.get(key), at, requestPath, year);
  return catalog && { requestPath, games: catalog.games };
}

const hasScheduleRevision = async (reader, year) =>
  (await readScheduleRevision({ read: (name) => reader.get(name) }, year)) !== null;

async function readStarterScope(reader, year, at) {
  const catalog = await readYearCatalog(reader, year, at);
  const starters = catalog && readCatalogStarters(catalog);
  return starters && { season: year, ...starters };
}

// Rotations keep only a club's latest starters, so each of their seasons' catalogs names the rest.
async function inventoryStarters(reader, state, at) {
  const year = state.pendingStarterYears.shift();
  if (year !== undefined) {
    const scope = await readStarterScope(reader, year, at);
    if (scope && (await hasScheduleRevision(reader, year))) {
      state.inventoryDigest = await appendDigest(state.inventoryDigest, year, scope);
      state.counts.numbers += scope.ids.length;
      state.counts.unnamedStarts += scope.unnamedStarts;
    } else state.unavailableStarterYears = addYears(state.unavailableStarterYears, [year]);
  }
  if (!state.pendingStarterYears.length) {
    state.stage = "associations";
    state.pendingStarterYears = state.starterYears.filter(
      (season) => !state.unavailableStarterYears.includes(season),
    );
  }
  return null;
}

async function readSource(reader, state, at) {
  if (state.source) {
    const { key, year, digest } = state.source;
    const value = key === null ? await readStarterScope(reader, year, at) : await reader.get(key);
    if ((await readDigest(key ?? year, value)) !== digest)
      return { error: "evidence_inputs_changed" };
    return { scope: key === null ? value : readRotationScope(key, value) };
  }
  const rows = await reader.list({
    prefix: ROTATION_KEY_PREFIX,
    ...(state.after && { startAfter: state.after }),
    limit: 1,
  });
  if (!rows.size) return readNextStarters(reader, state, at);
  const [key, value] = [...rows][0];
  state.examinedDigest = await appendDigest(state.examinedDigest, key, value);
  state.counts.rotationsExamined++;
  state.source = { key, year: null, offset: 0, digest: await readDigest(key, value) };
  return { scope: readRotationScope(key, value) };
}

async function readNextStarters(reader, state, at) {
  const year = state.pendingStarterYears.shift();
  if (year === undefined) {
    if (state.examinedDigest !== state.inventoryDigest) return { error: "evidence_inputs_changed" };
    state.stage = "done";
    return {};
  }
  const scope = await readStarterScope(reader, year, at);
  state.examinedDigest = await appendDigest(state.examinedDigest, year, scope);
  state.source = { key: null, year, offset: 0, digest: await readDigest(year, scope) };
  return { scope };
}

function advanceSource(state) {
  state.after = state.source.key ?? state.after;
  state.source = null;
}

async function enumerateAssociations(reader, state, at) {
  const row = await readSource(reader, state, at);
  if (row.error || state.stage === "done") return row.error ?? null;
  if (!row.scope || row.scope.season > state.current) {
    advanceSource(state);
    return null;
  }
  if (state.source.offset > row.scope.ids.length) return "evidence_checkpoint_unavailable";
  const lookup = createIdentityLookup(reader, "mlb");
  for (
    let count = 0;
    count < ASSOCIATION_BATCH && state.source.offset < row.scope.ids.length;
    count++
  ) {
    const id = row.scope.ids[state.source.offset++];
    const association = await lookup.readAssociation("game", "mlb", id);
    const problem = await lookup.readAssociationProblem("game", "mlb", id);
    state.counts.visited++;
    if (association === null && problem === null) {
      state.counts.absent++;
      continue;
    }
    state.counts.selected++;
    if (problem !== null) {
      recordOutcome(state, {
        classification: EVIDENCE_CLASSIFICATIONS.unresolved,
        reason: LOCAL_REASONS.associationProblem,
      });
      continue;
    }
    state.pending = {
      id,
      associationDigest: await readValueDigest(association),
      factsDigest: null,
      yearOffset: 0,
      chosen: null,
      conflict: false,
    };
    state.stage = "catalogs";
    return null;
  }
  if (state.source.offset >= row.scope.ids.length) advanceSource(state);
  return null;
}

async function joinCatalogs(reader, state, at) {
  const row = await readSource(reader, state, at);
  if (row.error) return row.error;
  const pending = state.pending;
  if (!pending || row.scope?.ids[state.source.offset - 1] !== pending.id)
    return "evidence_checkpoint_unavailable";
  const lookup = createIdentityLookup(reader, "mlb");
  const inspected = await lookup.inspectAssociation("game", "mlb", pending.id);
  const { association, entry, problem, coherent } = inspected;
  if ((await readValueDigest(association)) !== pending.associationDigest)
    return "evidence_inputs_changed";
  if (problem !== null) {
    recordOutcome(state, {
      classification: EVIDENCE_CLASSIFICATIONS.unresolved,
      reason: LOCAL_REASONS.associationProblem,
    });
  } else if (!coherent) {
    recordOutcome(state, {
      classification: EVIDENCE_CLASSIFICATIONS.unresolved,
      reason: LOCAL_REASONS.associationMismatch,
    });
  } else {
    const factsDigest = await readValueDigest(entry);
    if (pending.factsDigest !== null && pending.factsDigest !== factsDigest)
      return "evidence_inputs_changed";
    pending.factsDigest = factsDigest;
    for (let count = 0; count < CATALOG_BATCH && pending.yearOffset < state.years.length; count++) {
      const year = state.years[pending.yearOffset++];
      const catalog = await readYearCatalog(reader, year, at);
      if (!catalog || !(await hasScheduleRevision(reader, year))) {
        state.unavailableYears = addYears(state.unavailableYears, [year]);
        continue;
      }
      state.availableYears = addYears(state.availableYears, [year]);
      const source = {
        provider: "mlb-stats",
        selection: "configured-season",
        ...catalog,
      };
      const independent = readIndependentEvidence(source, pending.id);
      if (!independent.evidence.length) continue;
      const signature = await readValueDigest(independent.evidence);
      const outcome = classifyCandidate(
        { vendorId: pending.id, facts: entry.facts },
        [source],
        state.years,
      );
      if (pending.chosen && pending.chosen.signature !== signature) pending.conflict = true;
      else pending.chosen = { signature, outcome };
    }
    if (pending.yearOffset < state.years.length) return null;
    recordOutcome(
      state,
      pending.conflict || !pending.chosen
        ? {
            classification: EVIDENCE_CLASSIFICATIONS.unresolved,
            reason: pending.conflict
              ? EVIDENCE_REASONS.conflictingRecords
              : EVIDENCE_REASONS.identityUnavailable,
          }
        : pending.chosen.outcome,
    );
  }
  state.pending = null;
  state.stage = "associations";
  if (state.source.offset >= row.scope.ids.length) advanceSource(state);
  return null;
}

/**
 * Reads one bounded part of the retained starter population; cursors never leave the audit.
 * @param {{get: (key: string) => Promise<any>, list: (options: any) => Promise<Map<string, any>>}} reader
 * @param {any} after
 * @param {number} at
 */
export async function readEvidenceCohort(reader, after, at) {
  if (after !== "" && !isCensus(after))
    return {
      done: true,
      receipt: describeUnavailableEvidence("evidence_checkpoint_unavailable", at),
    };
  const state = after === "" ? createCensus() : structuredClone(after);
  let error;
  try {
    if (state.stage === "inventory") error = await inventoryRotations(reader, state);
    else if (state.stage === "starters") error = await inventoryStarters(reader, state, at);
    else if (state.stage === "associations") error = await enumerateAssociations(reader, state, at);
    else if (state.stage === "catalogs") error = await joinCatalogs(reader, state, at);
  } catch (failure) {
    if (failure instanceof RangeError || failure instanceof TypeError) throw failure;
    return {
      cursor: after,
      done: false,
      receipt: {
        ...describeCensus(after === "" ? createCensus() : after, at),
        available: false,
        reason: "evidence_read_failed",
        populationComplete: false,
        scopeVerified: false,
        unresolved: null,
      },
    };
  }
  if (error) return { done: true, receipt: describeUnavailableEvidence(error, at) };
  return { cursor: state, done: state.stage === "done", receipt: describeCensus(state, at) };
}
