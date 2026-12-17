import { RequestBudgetExhausted } from "./request-budget.js";
import { isSameJson } from "../page/compare.js";
import { SEASONS_COLLECTION } from "../page/store-path.js";

// What a league's background jobs share: one job serving every store with what each keeps in memory
// between runs, saving a document only when it changed, and the seasons a job fills from before the
// current one.

const PAST_RETRY_MS = 60 * 60 * 1000;

// When the store's last update ran, how long it said to wait, and when the next is due, under a key
// the store's paths can't name.
export const SCHEDULE_KEY = "poll:schedule";

/**
 * When a job's next run is due.
 * @param {string} name
 */
export const nameJobDueKey = (name) => `job-due:${name}`;

/**
 * Where the store marks a job's run as under way, until it ends.
 * @param {string} name
 */
export const nameRunningKey = (name) => `job-running:${name}`;

/**
 * Where a job's storage keeps a detail service's count.
 * @param {string} name
 */
export const nameCountKey = (name) => `count:${name}`;

// Where a job keeps when it may next try to fill each past season.
export const PAST_RETRY_PREFIX = "past-retry:";

/** @param {number} season */
const namePastRetryKey = (season) => `${PAST_RETRY_PREFIX}${season}`;

const JOB_PREFIX = "job:";

/**
 * The storage key a background job keeps one of its own values under.
 * @param {string} job @param {string} key
 */
export const nameJobKey = (job, key) => `${JOB_PREFIX}${job}:${key}`;

/**
 * What a background job keeps under its own key, whatever the job is named, or null for a key no
 * job keeps.
 * @param {string} key
 */
export function readJobInnerKey(key) {
  if (!key.startsWith(JOB_PREFIX)) return null;
  const named = key.slice(JOB_PREFIX.length);
  const separator = named.indexOf(":");
  return separator > 0 ? named.slice(separator + 1) : null;
}

/**
 * @param {Pick<JobContext, "storage" | "now">} context
 * @param {number} season
 * @param {() => Promise<boolean>} fill whether the season is complete
 * @returns {Promise<boolean>} whether a fill was attempted
 */
export async function tryPastSeason({ storage, now }, season, fill) {
  const key = namePastRetryKey(season);
  if (((await storage.get(key)) ?? -Infinity) > now()) return false;
  try {
    if (await fill()) await storage.delete(key);
    else await storage.put(key, now() + PAST_RETRY_MS);
  } catch (error) {
    if (!(error instanceof RequestBudgetExhausted)) await storage.put(key, now() + PAST_RETRY_MS);
    throw error;
  }
  return true;
}

/** @typedef {import("./season-store.js").JobContext} JobContext */
/** @typedef {(context: JobContext) => Promise<void>} StoreUpdate */

/**
 * A job that makes each store it serves its own update, with what that update keeps between runs.
 * One job serves every store made from its module, as each test makes its own.
 * @param {number} delayMs the wait from one run's start to the next
 * @param {() => StoreUpdate} createStoreUpdate
 * @returns {import("./season-store.js").BackgroundJob}
 */
export function createPerStoreJob(delayMs, createStoreUpdate) {
  /** @type {WeakMap<JobContext["docs"], StoreUpdate>} */
  const updates = new WeakMap();
  return {
    chooseDelay: () => delayMs,
    updateStore(context) {
      if (!updates.has(context.docs)) updates.set(context.docs, createStoreUpdate());
      return /** @type {StoreUpdate} */ (updates.get(context.docs))(context);
    },
  };
}

/**
 * Each document as a job last read or saved it, so a run compares without reading the store again.
 */
export function createSavedDocs() {
  /** @type {Map<string, any>} */
  const saved = new Map();

  /**
   * @param {Pick<JobContext["docs"], "read">} docs
   * @param {string} key
   */
  async function readDoc(docs, key) {
    if (!saved.has(key)) saved.set(key, await docs.read(key));
    return saved.get(key);
  }

  /**
   * Saves the document unless it's what the store already has, and says whether it saved it.
   * @param {Pick<JobContext["docs"], "read" | "write">} docs
   * @param {string} key
   * @param {any} doc
   */
  async function saveDoc(docs, key, doc) {
    if (isSameJson(await readDoc(docs, key), doc)) return false;
    await docs.write(key, doc);
    saved.set(key, doc);
    return true;
  }

  return { readDoc, saveDoc };
}

/**
 * Where a job keeps a version of what it keeps under `key`, the first version under `key` itself,
 * since each record's first version was saved under the bare key, before records had versions.
 * @param {string} key
 * @param {number} version
 */
export const nameVersionedKey = (key, version) => (version === 1 ? key : `${key}:v${version}`);

/**
 * Forgets what a job kept under a key's earlier versions, each once while the store stays in
 * memory, so raising a version leaves nothing behind in the job's storage.
 */
export function createVersionForgetter() {
  /** @type {Set<string>} */
  const forgotten = new Set();

  /**
   * @param {JobContext["storage"]} storage
   * @param {(version: number) => string} nameKey the key a version is kept under
   * @param {number} version the current one, which stays
   */
  return async function forgetEarlierVersions(storage, nameKey, version) {
    for (let earlier = 1; earlier < version; earlier += 1) {
      const key = nameKey(earlier);
      if (forgotten.has(key)) continue;
      forgotten.add(key);
      await storage.delete(key);
    }
  };
}

/**
 * The seasons the store keeps from before the current one, newest first.
 * @param {Pick<JobContext["docs"], "list">} docs
 * @param {number} current
 */
export async function listPastSeasons(docs, current) {
  const seasons = await docs.list(SEASONS_COLLECTION);
  return seasons
    .map((/** @type {any} */ saved) => Number(saved?.year))
    .filter((year) => Number.isInteger(year) && year < current)
    .sort((first, second) => second - first);
}
