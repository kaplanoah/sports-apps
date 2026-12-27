import { sortKeysDeeply } from "../page/json-shape.js";
import { countClaudeCalls } from "./claude.js";
import { mergeReadDetails } from "./detail-merge.js";
import {
  SCHEDULE_KEY,
  nameCountKey,
  nameJobDueKey,
  nameJobKey,
  nameRunningKey,
} from "./background-job.js";
import { DETAIL_ANSWER_PREFIX, DETAIL_READS_JOB } from "./detail-reads.js";
import { nameStoredFeedKey } from "./feed-keeper.js";
import { createIdentityDocuments } from "./identity-documents.js";
import { LEAGUE_RECORD_IDS } from "./identity.js";
import { STORE_RECORD_RENAMES } from "./store-record-renames.js";
import { isSavedByRelease } from "./saved-release.js";
import {
  createRequestBudget,
  RequestBudgetExhausted,
  ALARM_REQUEST_ALLOWANCE,
  HISTORY_REQUESTS_PER_RUN,
} from "./request-budget.js";
import {
  JOB_FEEDS_KEY,
  LIVE_FEEDS_KEY,
  listFailureReasons,
  nameJobFeeds,
  noteFeedFailures,
} from "./feed-failures.js";
import { createGameReminders } from "./game-reminders.js";
import { describePartOrigins, nameProvenanceKey, recordPartOrigins } from "./part-provenance.js";
import { mergeDocument } from "./source-merge.js";
import { PartOriginChanges, validateSportsData } from "./sports-schema.js";
import { isSameJson } from "../page/compare.js";
import { readEasternDay } from "../page/days.js";
import {
  CURRENT_SEASON_PATH,
  RECORD_ID_PATH,
  STATUS_PATH,
  isRecordId,
  isRecordType,
  isStoreDocumentPath,
  isStoreName,
} from "../page/store-path.js";
import { createPrivateStorage } from "./private-storage.js";
import { PUSH_PRIVATE_PREFIXES, createPushService } from "./push.js";
import { describeError, respondError, respondJson, respondMethodNotAllowed } from "./responses.js";

// An app's saved data, kept in one Durable Object so every device reads the latest write.
// Documents come back with sorted keys, and a missing one reads as null. The page can read any
// document but writes none, since what a viewer chooses stays on their own device.
//
// An alarm keeps the current season up to date from the league while no page is open, and tells
// subscribed devices about new updates. It also wakes for reminder verification, delivery and
// retries. With no page open, only notifications need the updates,
// and those can wait a little, so updates come less often until a page opens, which hears whether
// the update it brings forward is coming and when each update is done. Each page says
// which documents it watches, and hears only of changes to those. A league can keep
// details of the games pages have open, like a box score, read with each update while they need
// it, and run work of its own beside the season's updates, like reading the news. Detail services
// count the reads a job would normally have spared.
// Each update's status goes in `live/status`, and an update that fails is tried again after a wait
// that grows with each failure in a row. Which of the league's feeds are failing, since when and
// why, goes in `live/feeds`, and each background job's in its own storage, for the Worker's health.

/**
 * What a league's own work gets from the store: its documents, storage of its own under keys the
 * store's paths can't name, the store's reading of the league, the Worker's secrets, and the clock.
 * @typedef {object} JobContext
 * @property {SeasonDocuments} docs
 * @property {ReturnType<typeof import("./identity.js").createIdentityLookup> | null} [identityLookup]
 * @property {import("./identity.js").RecordIds} recordIds how the league's reads name a record
 * @property {(fetchImpl: typeof fetch) => SnapshotLoader<SeasonSnapshot>} createLoadSnapshot
 *   the store's reading of the league, made on the fetch it's handed, so a run that counts its
 *   requests counts these too
 * @property {{ get: (key: string) => Promise<any>, put: (key: string, value: any) => Promise<void>, delete: (key: string) => Promise<boolean>, list: (prefix: string) => Promise<Map<string, any>> }} storage
 * @property {Record<string, any>} env
 * @property {import("./claude.js").Claude} [claude] the claude service, each call counted as a request
 * @property {() => number} [remainingRequests] how many history requests this run may still make
 * @property {(failures: Record<string, string>) => Promise<void>} [saveFeedFailures] keeps, for the
 *   Worker's health, why each feed that failed in a live run did, by the feed's name
 * @property {typeof fetch} fetchImpl
 * @property {() => number} now
 */

/** @typedef {JobContext & { countLeagueRead: (job: string) => Promise<void> }} DetailContext */

/**
 * Work a league's store does on its own schedule. A run that takes long, like asking Claude, goes
 * on beside the season's updates and never holds them up.
 * @typedef {object} BackgroundJob
 * @property {(now: number) => number} chooseDelay the wait from one run's start to the next
 * @property {(context: JobContext) => Promise<void>} [updateHistory] fills history after live jobs and reminders
 * @property {(context: JobContext) => Promise<void>} updateStore one run: brings what the job keeps
 *   in the store up to date
 */

/**
 * The snapshot fields the store itself reads. Other fields belong to the league's callbacks.
 * @typedef {{ season: number, failures?: Record<string, string>, nextReadAt?: number }} SeasonSnapshot
 */

/**
 * @template {SeasonSnapshot} Snapshot
 * @typedef {(season: number, options?: { verify?: boolean }) => Promise<Snapshot>} SnapshotLoader
 */

/**
 * The documents a league reads and saves. Their contents belong to the league.
 * @typedef {object} SeasonDocuments
 * @property {(key: string) => Promise<any>} read
 * @property {(collection: string) => Promise<any[]>} list
 * @property {(key: string, document: object) => Promise<void>} write
 * @property {(key: string, change: (document: any) => object | null) => Promise<void>} update
 * @property {(key: string, previous: object, document: object, options?: ReplaceOptions) => Promise<boolean>} replaceIfUnchanged
 * @property {(key: string, merge: import("./source-merge.js").DocumentMerge) => Promise<boolean>} merge
 *   saves the sources' fresh answers onto the document, and answers whether it holds them
 * @property {(key: string) => Promise<void>} remove
 */

/**
 * A guarded replacement validates its identity guards in the transaction that saves the document.
 * @typedef {object} ReplaceOptions
 * @property {import("./identity.js").IdentityGuard[]} [identityGuards]
 */

/**
 * What a league hands the store. A snapshot and the updates used for notifications keep their
 * own shapes through every callback; the store never interprets their league-specific fields.
 * @template {SeasonSnapshot} Snapshot
 * @template Updates
 * @typedef {object} League
 * @property {(storage: import("./feed-keeper.js").FeedStorage, fetchImpl: typeof fetch, readDoc: SeasonDocuments["read"], identityLookup: ReturnType<typeof import("./identity.js").createIdentityLookup> | null) => SnapshotLoader<Snapshot>} createLoadSnapshot
 *   reads the league through `fetchImpl`, keeping what it may read again in `storage`
 * @property {(loadSnapshot: SnapshotLoader<Snapshot>, now: number) => Promise<Snapshot>} loadCurrentSnapshot
 * @property {(docs: SeasonDocuments, season: number) => Promise<Updates>} readUpdates
 * @property {(docs: SeasonDocuments, snapshot: Snapshot) => Promise<void>} saveSnapshot
 * @property {(snapshot: Snapshot) => Record<string, string>} describeSnapshotStatus
 * @property {Record<string, string>} [statusFields] the league's own fields of the saved status,
 *   each as it reads with nothing to report
 * @property {(snapshot: Snapshot, now: number) => number} choosePollDelay the wait until the next
 *   update
 * @property {(change: { before: Updates, after: Updates, snapshot: Snapshot, now: number }) => object[]} listNotifications
 * @property {(snapshot: Snapshot) => ReturnType<typeof import("../page/reminder-games.js").listTimedReminderGames>} [listReminderGames]
 * @property {string} [detailsCollection] where the details of the games pages have open are kept
 * @property {string[]} [detailFields] the fields of those details that a read settles on its own;
 *   without them a game's details are one whole
 * @property {(options: { fetchImpl: typeof fetch, recordIds: import("./identity.js").RecordIds, identityLookup: ReturnType<typeof import("./identity.js").createIdentityLookup> | null }) => (id: string, snapshot: Snapshot, stored: any) => Promise<object | null>} [createLoadDetails]
 *   reads a game's details, or answers null while it needs none
 * @property {(context: DetailContext) => (url: URL) => Promise<Response | null>} [createReadDetail]
 * @property {Record<string, BackgroundJob>} [backgroundJobs]
 * @property {import("./identity-documents.js").IdentityPolicy} [identity]
 * @property {import("./identity-migration.js").StoreRecordRename[]} [recordRenames] how each of
 *   the league's own stored records takes the IDs its store moves to, ahead of the shared ones
 * @property {string | null} [release] the commit the Worker was built from, or null outside a
 *   build
 */

export const LEAGUE_READS_COUNT = "leagueReads";
const MAX_LISTED = 100;
const MERGE_ATTEMPTS = 3;
// No season is current more than a year ahead of the calendar, so a store kept on a later one by
// mistake steps back to the one its league names.
const isPossiblyCurrent = (/** @type {number} */ season, /** @type {number} */ now) =>
  season <= readEasternDay(now).year + 1;
// The whole league failing to load counts as a feed of its own beside the ones a snapshot names.
const LEAGUE_FEED = "league";
const BLANK_STATUS = { error: "", detail: "", write: "" };
const RETRY_MS = [30e3, 60e3, 2 * 60e3, 5 * 60e3, 10 * 60e3];
const UNWATCHED_DELAY_MS = 50e3;
// A page that opens on a season this old has the update it would have had if it had been open.
const STALE_MS = 15 * 60e3;
const MAX_WATCHED = 50;

async function savePartOrigins(transaction, key, changes) {
  const provenanceKey = nameProvenanceKey(key);
  const saved = (await transaction.get(provenanceKey)) ?? null;
  const provenance = sortKeysDeeply(recordPartOrigins(saved, changes));
  if (isSameJson(saved, provenance)) return;
  if (Object.keys(provenance.parts).length) await transaction.put(provenanceKey, provenance);
  else await transaction.delete(provenanceKey);
}

function readPath(pathname) {
  const [, root, collection, id, ...rest] = pathname.split("/");
  const isValid =
    root === "store" &&
    isStoreName(collection) &&
    (id === undefined || isStoreName(id)) &&
    !rest.length;
  return isValid ? { collection, id } : null;
}

// A status saved before its league had a field reads that field as blank.
const isSameStatus = (stored, current) =>
  !!stored && Object.entries(current).every(([field, value]) => (stored[field] ?? "") === value);

const isWatchedPath = (path) => {
  const text = String(path);
  return isStoreDocumentPath(text) || (text.endsWith("/") && isStoreName(text.slice(0, -1)));
};

// What a page says it watches: documents by path, and collections by name and a slash.
function readWatching(message) {
  let body;
  try {
    body = JSON.parse(String(message));
  } catch {
    return null;
  }
  const watching = body?.watching;
  const isValid =
    Array.isArray(watching) && watching.length <= MAX_WATCHED && watching.every(isWatchedPath);
  return isValid ? watching : null;
}

// A page that hasn't said what it watches hears of every change.
const listWatched = (socket) => socket.deserializeAttachment?.()?.watching ?? null;

function isWatching(socket, path) {
  const watching = listWatched(socket);
  return (
    !watching ||
    watching.some((entry) => entry === path || (entry.endsWith("/") && path.startsWith(entry)))
  );
}

// What a league's reads keep between updates, under keys the store's paths can't name.
/** @param {any} storage @param {any} identities */
const createFeedStorage = (storage, identities) => ({
  get: (key) => storage.get(nameStoredFeedKey(key)),
  put: (key, value) =>
    identities
      ? identities.writeEvidenceSource(nameStoredFeedKey(key), value)
      : storage.put(nameStoredFeedKey(key), value),
  delete: (key) =>
    identities
      ? identities.writeEvidenceSource(nameStoredFeedKey(key), undefined)
      : storage.delete(nameStoredFeedKey(key)),
});

function openWatchSocket(ctx) {
  const [client, server] = Object.values(new WebSocketPair());
  ctx.acceptWebSocket(server);
  return { socket: server, response: new Response(null, { status: 101, webSocket: client }) };
}

/**
 * Tells a page whether the store is updating the season, so a page that opens can wait for that
 * update rather than draw what the store holds and then draw again.
 * @param {{ send: (message: string) => void }} socket
 * @param {boolean} isUpdating
 */
function sendUpdating(socket, isUpdating) {
  try {
    socket.send(JSON.stringify({ updating: isUpdating }));
  } catch {
    // A socket that closed mid-send reconnects and hears it again.
  }
}

/**
 * @template {SeasonSnapshot} Snapshot
 * @template Updates
 * @param {League<Snapshot, Updates>} league
 */
export function createSeasonStore(league) {
  const release = league.release ?? null;

  /** @param {{ release?: string | null } | undefined} schedule */
  const isFromEarlierRelease = (schedule) => !!schedule && !isSavedByRelease(schedule, release);

  return class SeasonStore {
    constructor(
      ctx,
      env,
      {
        openSocket = openWatchSocket,
        now = () => Date.now(),
        fetchImpl = (input, init) => fetch(input, init),
        createLoadSnapshot = (/** @type {typeof fetch} */ fetchWith) =>
          league.createLoadSnapshot(
            createFeedStorage(ctx.storage, this.identities),
            fetchWith,
            (key) => ctx.storage.get(key),
            this.identities?.lookup ?? null,
          ),
        loadDetails = undefined,
      } = {},
    ) {
      this.ctx = ctx;
      this.privateStorage = createPrivateStorage(ctx.storage, env.STORE_KEY, PUSH_PRIVATE_PREFIXES);
      this.identities = league.identity
        ? createIdentityDocuments(ctx.storage, league.identity, now)
        : null;
      ctx.blockConcurrencyWhile(() => this.prepareRecords());
      this.recordIds = this.identities?.recordIds ?? LEAGUE_RECORD_IDS;
      this.env = env;
      this.requestCount = 0;
      this.fetchImpl = (input, init) => {
        this.requestCount += 1;
        return fetchImpl(input, init);
      };
      this.claude = countClaudeCalls(env.CLAUDE, () => {
        this.requestCount += 1;
      });
      this.historyRun = null;
      this.historyGeneration = null;
      this.alarmGeneration = 0;
      /** @type {Map<string, Promise<void>>} */
      this.jobRuns = new Map();
      this.openSocket = openSocket;
      this.createLoadSnapshot = createLoadSnapshot;
      this.loadSnapshot = createLoadSnapshot(this.fetchImpl);
      this.loadDetails =
        loadDetails === undefined
          ? (league.createLoadDetails?.({
              fetchImpl: this.fetchImpl,
              recordIds: this.recordIds,
              identityLookup: this.identities?.lookup ?? null,
            }) ?? null)
          : loadDetails;
      this.now = now;
      this.hasAlarm = false;
      this.hasNotedEvidenceWriter = false;
      this.failures = 0;
      this.push = createPushService({
        storage: this.privateStorage,
        now,
        fetchImpl: this.fetchImpl,
      });
      this.reminders = createGameReminders({
        storage: ctx.storage,
        push: this.push,
        now,
        verify: () => this.verifyReminderGames(),
        validateIdentityGuards: (transaction, guards) =>
          this.identities?.lookup.validateGuards(transaction, guards) ?? Promise.resolve(false),
      });
      /** @type {Map<string, Promise<void>>} */
      this.docUpdates = new Map();
      this.countUpdates = new Map();
      /** @type {SeasonDocuments} */
      this.docs = {
        read: async (key) => (await ctx.storage.get(key)) ?? null,
        list: async (collection) => [
          ...(await ctx.storage.list({ prefix: `${collection}/` })).values(),
        ],
        write: (key, doc) => this.putDoc(key, doc),
        update: (key, change) => this.updateDoc(key, change),
        replaceIfUnchanged: (key, previous, document, options) =>
          this.replaceDocIfUnchanged(key, previous, document, options),
        merge: (key, merge) => this.mergeDoc(key, merge),
        remove: (key) => this.deleteDoc(key),
      };
      this.readDetail = league.createReadDetail?.({
        docs: this.docs,
        storage: this.createJobStorage(DETAIL_READS_JOB),
        countLeagueRead: async (job) => {
          await this.incrementJobCount(job, LEAGUE_READS_COUNT);
        },
        createLoadSnapshot: this.createLoadSnapshot,
        identityLookup: this.identities?.lookup ?? null,
        recordIds: this.recordIds,
        env,
        claude: this.claude,
        fetchImpl: this.fetchImpl,
        now,
      });
    }

    // One step at a time, since both write the records that name a device.
    async prepareRecords() {
      await this.encryptDevices();
      const storeIdMode = league.identity?.storeIdMode;
      if (storeIdMode) await this.moveStoreIds(storeIdMode, league.recordRenames);
    }

    /** Encrypts what an earlier release stored of each device. */
    encryptDevices() {
      return this.privateStorage
        .encryptStoredRecords()
        .catch((error) => console.error("The stored devices weren't encrypted", error));
    }

    /**
     * Moves the store's records to the league's ID mode before any event reaches the store, so
     * no write names or registers a record under one mode and publishes it under the other. A
     * move that fails leaves every record as it was, and the store keeps serving them.
     * @param {"vendor" | "internal"} target
     * @param {import("./identity-migration.js").StoreRecordRename[]} [leagueRenames]
     */
    moveStoreIds(target, leagueRenames = []) {
      const rules = [...leagueRenames, ...STORE_RECORD_RENAMES];
      return this.identities
        .migrateStoreIds({ storage: this.privateStorage, target, rules, release })
        .catch((error) => console.error("The store's records kept their IDs", error));
    }

    async fetch(request) {
      await this.startUpdating();
      const { pathname, searchParams } = new URL(request.url);
      if (pathname === "/watch") return this.acceptWatcher(request);
      if (pathname.startsWith("/push/")) {
        const response = await this.push.serveRequest(request, pathname);
        if (response.ok && ["PUT", "DELETE"].includes(request.method)) {
          await this.reminders.refreshDevices();
          await this.armReminderAlarm();
        }
        return response;
      }
      if (pathname === `/${RECORD_ID_PATH}`) return this.serveRecordId(request, searchParams);
      if (this.readDetail && !pathname.startsWith("/store/")) {
        if (request.method !== "GET") return respondMethodNotAllowed(["GET"]);
        const response = await this.readDetail(new URL(request.url));
        if (response) return response;
      }
      const path = readPath(pathname);
      if (!path) return respondError(404, "not_found", "No such path.");
      if (request.method !== "GET") return respondMethodNotAllowed(["GET"]);
      if (path.id === undefined) return this.listDocs(path.collection, searchParams);
      return this.readDoc(`${path.collection}/${path.id}`);
    }

    // Answers the ID the store keeps a record under for the league's ID or its minted ID, and an ID
    // it doesn't hold as it is, so a page can open what an old link names.
    async serveRecordId(request, searchParams) {
      if (request.method !== "GET") return respondMethodNotAllowed(["GET"]);
      const type = searchParams.get("type");
      const id = searchParams.get("id");
      if (!isRecordType(type) || !isRecordId(type, id))
        return respondError(400, "invalid_argument", "Name a game or player and its ID.");
      return respondJson({ id: await this.recordIds.resolve(type, id) });
    }

    async acceptWatcher(request) {
      if (request.headers.get("upgrade") !== "websocket")
        return respondError(426, "upgrade_required", "Open this path as a WebSocket.");
      const { socket, response } = this.openSocket(this.ctx);
      sendUpdating(socket, await this.bringUpdateForward());
      return response;
    }

    // The update an open page would have had comes now, rather than when the store, with no page
    // open, would next have looked. Returns whether that update is due at once, as it is for a
    // season the last release updated.
    async bringUpdateForward() {
      const schedule = await this.ctx.storage.get(SCHEDULE_KEY);
      if (!schedule) return false;
      const now = this.now();
      const dueAt = Math.max(now, schedule.at + Math.min(schedule.delay, STALE_MS));
      if (!(schedule.dueAt <= dueAt))
        await this.ctx.storage.put(SCHEDULE_KEY, { ...schedule, dueAt });
      const alarmAt = await this.ctx.storage.getAlarm();
      if (alarmAt === null || alarmAt > dueAt) await this.ctx.storage.setAlarm(dueAt);
      return dueAt <= now || isFromEarlierRelease(schedule);
    }

    incrementJobCount(job, name) {
      const key = `${job}:${name}`;
      const pending = (this.countUpdates.get(key) ?? Promise.resolve()).then(async () => {
        const storage = this.createJobStorage(job);
        const count = ((await storage.get(nameCountKey(name))) ?? 0) + 1;
        await storage.put(nameCountKey(name), count);
        return count;
      });
      this.countUpdates.set(
        key,
        pending.catch(() => {}),
      );
      return pending;
    }

    async listDocs(collection, searchParams) {
      const requested = Number(searchParams.get("limit")) || MAX_LISTED;
      const limit = Math.min(Math.max(requested, 1), MAX_LISTED);
      const stored = await this.ctx.storage.list({ prefix: `${collection}/`, limit });
      const docs = [...stored].map(([key, data]) => ({
        id: key.slice(collection.length + 1),
        data,
      }));
      return respondJson({ docs });
    }

    async readDoc(key) {
      const data =
        key === "health/status"
          ? {
              feeds: await this.readFailingFeeds(),
              ...(this.identities && { identity: await this.identities.readStatus() }),
            }
          : await this.ctx.storage.get(key);
      return respondJson({ data: data ?? null });
    }

    async putDoc(key, doc) {
      const previous = await this.ctx.storage.get(key);
      if (this.identities) {
        const prepared = await this.identities.prepareDocumentWrite(key, doc, previous);
        const data = sortKeysDeeply(prepared.document);
        if (await this.identities.publishDocument(key, data, previous, prepared.failed))
          this.announceChange(key, data);
        return;
      }
      const data = sortKeysDeeply(doc);
      if (isSameJson(previous, data)) return;
      await this.ctx.storage.put(key, data);
      this.announceChange(key, data);
    }

    // Changes to a document more than one of the store's runs write, like a season's record, which
    // its updates and a job both write, go one at a time, each on what the one before left, so a
    // run never writes back a copy it read before another's change. `change` answers the document
    // to save, or null to leave it as it is.
    /**
     * @param {string} key
     * @param {(doc: any) => any} change
     */
    updateDoc(key, change) {
      return this.queueDocChange(key, async () => {
        const doc = change((await this.ctx.storage.get(key)) ?? null);
        if (doc) await this.putDoc(key, doc);
      });
    }

    /**
     * @template T
     * @param {string} key
     * @param {() => Promise<T>} step
     * @returns {Promise<T>}
     */
    queueDocChange(key, step) {
      const queued = (this.docUpdates.get(key) ?? Promise.resolve()).then(step);
      this.docUpdates.set(
        key,
        queued.then(
          () => {},
          () => {},
        ),
      );
      return queued;
    }

    /**
     * @param {string} key
     * @param {object} previous
     * @param {object} document
     * @param {ReplaceOptions} [options]
     */
    async replaceDocIfUnchanged(key, previous, document, options = {}) {
      const data = sortKeysDeeply(document);
      let changed = false;
      const matched = await this.queueDocChange(key, () =>
        this.ctx.storage.transaction(async (transaction) => {
          const latest = await transaction.get(key);
          if (!isSameJson(latest, previous)) return false;
          if (
            Object.hasOwn(options, "identityGuards") &&
            !(await this.identities?.lookup.validateGuards(transaction, options.identityGuards))
          )
            return false;
          if (!isSameJson(latest, data)) {
            await transaction.put(key, data);
            changed = true;
          }
          return true;
        }),
      );
      if (changed) this.announceChange(key, data);
      return matched;
    }

    /**
     * @param {string} key
     * @param {import("./source-merge.js").DocumentMerge} merge
     */
    mergeDoc(key, merge) {
      return this.queueDocChange(key, () => this.saveMerge(key, merge));
    }

    // A part whose guards stopped holding is refused and the merge tried again without it, which
    // ends since each refusal rules out one source's answer for one part. A write landing between
    // the merge's read and its save has it read again, a few times at most.
    /**
     * @param {string} key
     * @param {import("./source-merge.js").DocumentMerge} merge
     */
    async saveMerge(key, merge) {
      /** @type {import("./source-merge.js").RefusedPart[]} */
      const refused = [];
      let conflicts = 0;
      while (conflicts < MERGE_ATTEMPTS) {
        const outcome = await this.commitMerge(key, merge, refused);
        if (outcome === "conflict") conflicts += 1;
        else if (outcome !== "refused") return outcome === "saved";
      }
      return false;
    }

    /**
     * @param {string} key
     * @param {import("./source-merge.js").DocumentMerge} merge
     * @param {import("./source-merge.js").RefusedPart[]} refused
     * @returns {Promise<"saved" | "empty" | "conflict" | "refused">}
     */
    async commitMerge(key, merge, refused) {
      const saved = (await this.ctx.storage.get(key)) ?? null;
      const provenance = (await this.ctx.storage.get(nameProvenanceKey(key))) ?? null;
      const identities = this.identities;
      const merged = await mergeDocument(merge, saved, provenance, {
        refused,
        prepare: identities && ((document) => identities.addDocumentFacts(key, document)),
      });
      if (!merged.document) return "empty";
      if (await this.refuseStaleParts(this.ctx.storage, merged, refused)) return "refused";
      const prepared = identities
        ? await identities.prepareDocumentWrite(key, merged.document, saved ?? undefined)
        : { document: merged.document, failed: false };
      const data = sortKeysDeeply(prepared.document);
      const origins = validateSportsData(
        PartOriginChanges,
        await describePartOrigins(merge.readParts(data), merged.sources, merge.at),
      );
      /** @type {"saved" | "conflict" | "refused"} */
      let outcome = "saved";
      const condition = {
        admits: async (/** @type {any} */ transaction, /** @type {any} */ current) => {
          if (!isSameJson(current ?? null, saved)) outcome = "conflict";
          else if (await this.refuseStaleParts(transaction, merged, refused)) outcome = "refused";
          else outcome = "saved";
          return outcome === "saved";
        },
        saveBeside: (/** @type {any} */ transaction) => savePartOrigins(transaction, key, origins),
      };
      const changed = identities
        ? await identities.publishDocument(
            key,
            data,
            saved ?? undefined,
            prepared.failed,
            condition,
          )
        : await this.ctx.storage.transaction(async (transaction) => {
            const current = await transaction.get(key);
            if (!(await condition.admits(transaction, current))) return false;
            const isChanging = !isSameJson(current, data);
            if (isChanging) await transaction.put(key, data);
            await condition.saveBeside(transaction);
            return isChanging;
          });
      if (changed) this.announceChange(key, data);
      return outcome;
    }

    /**
     * Adds to `refused` each part whose source's guards no longer hold, and says whether any did.
     * A store without identities can check no guard, so every guarded part is refused.
     * @param {any} reader storage or a transaction
     * @param {{ sources: Record<string, string | null>, guards: Record<string, import("./identity.js").IdentityGuard[]> }} merged
     * @param {import("./source-merge.js").RefusedPart[]} refused
     */
    async refuseStaleParts(reader, merged, refused) {
      let isAnyStale = false;
      for (const [name, guards] of Object.entries(merged.guards)) {
        if (await this.identities?.lookup.validateGuards(reader, guards)) continue;
        refused.push({ name, source: /** @type {string} */ (merged.sources[name]) });
        isAnyStale = true;
      }
      return isAnyStale;
    }

    // The document and its parts' origins go together, after any change already queued for it, so
    // a queued write can't leave origins behind for a document that's gone.
    async deleteDoc(key) {
      await this.queueDocChange(key, async () => {
        if (!(await this.identities?.isEvidenceSource(key)))
          return this.ctx.storage.delete([nameProvenanceKey(key), key]);
        return this.ctx.storage.transaction(async (transaction) => {
          const previous = await transaction.get(key);
          const result = await transaction.delete([nameProvenanceKey(key), key]);
          await this.identities.invalidateEvidenceSource(transaction, key, previous, undefined);
          return result;
        });
      });
      await this.identities?.forgetSource(key).catch(() => {});
      this.announceChange(key, null);
    }

    // A stored alarm outlives deploys, so this starts the updates only the first time, and brings
    // the alarm forward for a job a deploy added, or for the season a deploy hasn't updated yet,
    // rather than leaving it until the last version's alarm comes due.
    async startUpdating() {
      if (this.hasAlarm) return;
      const alarmAt = await this.ctx.storage.getAlarm();
      if (alarmAt === null || (alarmAt > this.now() && (await this.isBehindDeploy())))
        await this.ctx.storage.setAlarm(this.now());
      this.hasAlarm = true;
    }

    async isBehindDeploy() {
      const schedule = await this.ctx.storage.get(SCHEDULE_KEY);
      return isFromEarlierRelease(schedule) || (await this.hasUnstartedJob());
    }

    async hasUnstartedJob() {
      const names = Object.keys(league.backgroundJobs ?? {});
      const dueTimes = await Promise.all(
        names.map((name) => this.ctx.storage.get(nameJobDueKey(name))),
      );
      return dueTimes.some((dueAt) => dueAt === undefined);
    }

    // One alarm serves the season and every background job, each when it's due. An alarm whose
    // storage failed is set again for a retry, since one never set would stop every update.
    async alarm() {
      const now = this.now();
      const generation = ++this.alarmGeneration;
      const requestsBefore = this.requestCount;
      let nextAt = now + RETRY_MS[0];
      try {
        await this.noteEvidenceWriter();
        const seasonDueAt = await this.updateSeasonWhenDue(now);
        await this.noteEvidenceWriter();
        await this.runReminders(() => this.reminders.checkDue());
        const jobDueTimes = await this.startDueJobs(now);
        this.startHistory(requestsBefore, generation);
        const updatedSeasonAt = (await this.ctx.storage.get(SCHEDULE_KEY))?.dueAt ?? seasonDueAt;
        const reminderAt = await this.runReminders(
          () => this.reminders.findNextDeadline(),
          this.now() + RETRY_MS.at(-1),
        );
        nextAt = Math.min(
          updatedSeasonAt,
          ...jobDueTimes,
          reminderAt <= this.now() ? this.now() + RETRY_MS[0] : reminderAt,
        );
      } catch (error) {
        console.error(`The store's alarm failed: ${describeError(error)}`);
      } finally {
        await this.ctx.storage.setAlarm(nextAt);
      }
    }

    // An update saves its release, so this reads the last release's before this one's first update
    // and its own after, before any job counts evidence on it.
    async noteEvidenceWriter() {
      if (this.hasNotedEvidenceWriter || !this.identities) return;
      const updatedBy = (await this.ctx.storage.get(SCHEDULE_KEY))?.release ?? null;
      await this.identities.noteEvidenceWriter(updatedBy, release);
      this.hasNotedEvidenceWriter = updatedBy === release;
    }

    // The season keeps updating while the store can't read its devices.
    /**
     * @template Result
     * @param {() => Promise<Result>} work
     * @param {Result} [fallback] what to answer when it fails
     */
    async runReminders(work, fallback) {
      try {
        return await work();
      } catch (error) {
        console.error(`The game reminders failed: ${describeError(error)}`);
        return fallback;
      }
    }

    async armReminderAlarm() {
      const dueAt = await this.reminders.findNextDeadline();
      const alarmAt = await this.ctx.storage.getAlarm();
      if (Number.isFinite(dueAt) && (alarmAt === null || dueAt < alarmAt))
        await this.ctx.storage.setAlarm(Math.max(this.now(), dueAt));
    }

    // A verifying read reads the feeds it verifies again, and a kept answer stands in for one that
    // fails only where it can't send a reminder for a game the league no longer holds, so one that
    // can't verify the games knows less than the last update did, and leaves what that update
    // saved, and its status, as they are.
    async verifyReminderGames() {
      if (!league.listReminderGames) return;
      const snapshot = await this.loadCurrentSnapshot({ verify: true }).catch((error) => {
        console.error(`Verifying the reminders' games failed: ${describeError(error)}`);
        return null;
      });
      if (!snapshot || !league.listReminderGames(snapshot)) {
        if (snapshot?.nextReadAt !== undefined)
          await this.advanceSeasonPoll(snapshot.nextReadAt - this.now());
        await this.reminders.saveGames(null);
        return;
      }
      const { delay } = await this.saveSeason(snapshot, { verify: true });
      await this.advanceSeasonPoll(delay);
    }

    /** @param {number} delay */
    async advanceSeasonPoll(delay) {
      const at = this.now();
      const dueAt = at + this.slowWhenUnwatched(Math.max(0, delay));
      const schedule = await this.ctx.storage.get(SCHEDULE_KEY);
      if (schedule?.dueAt <= dueAt) return;
      await this.ctx.storage.put(SCHEDULE_KEY, { at, delay, dueAt, release });
      const alarmAt = await this.ctx.storage.getAlarm();
      if (alarmAt === null || dueAt < alarmAt) await this.ctx.storage.setAlarm(dueAt);
    }

    // A season once current stays current, since a league tells its next one from its feeds, and
    // one that fails for an update would hand pages the season before.
    /** @param {{ verify?: boolean }} [options] */
    async loadCurrentSnapshot({ verify = false } = {}) {
      const load = (/** @type {number} */ season) => this.loadSnapshot(season, { verify });
      const snapshot = await league.loadCurrentSnapshot(load, this.now());
      const kept = (await this.docs.read(CURRENT_SEASON_PATH))?.season ?? snapshot.season;
      return kept > snapshot.season && isPossiblyCurrent(kept, this.now()) ? load(kept) : snapshot;
    }

    // A schedule saved before it had a due time reads as due, as does one an earlier release saved,
    // so what a deploy saves differently doesn't wait for the last release's schedule.
    async updateSeasonWhenDue(now) {
      const schedule = await this.ctx.storage.get(SCHEDULE_KEY);
      if (schedule?.dueAt > now && !isFromEarlierRelease(schedule)) return schedule.dueAt;
      let delay = RETRY_MS[0];
      try {
        delay = await this.updateSeason();
      } catch (error) {
        // Cloudflare would retry a failed alarm on its own schedule, on top of the one set here.
        console.error(`The season update failed: ${describeError(error)}`);
      }
      const at = this.now();
      const dueAt = at + this.slowWhenUnwatched(delay);
      await this.ctx.storage.put(SCHEDULE_KEY, { at, delay, dueAt, release });
      // An update that changed nothing pushes nothing, so a page waiting for it hears it's done.
      for (const socket of this.ctx.getWebSockets()) sendUpdating(socket, false);
      return dueAt;
    }

    startDueJobs(now) {
      const jobs = Object.entries(league.backgroundJobs ?? {});
      return Promise.all(jobs.map(([name, job]) => this.startJobWhenDue(name, job, now)));
    }

    startHistory(requestsBefore, generation) {
      if (this.historyRun && this.historyGeneration === generation) return;
      const pending = [...(this.historyRun ? [this.historyRun] : []), ...this.jobRuns.values()];
      const history = Promise.allSettled(pending)
        .then(async () => {
          const limit = Math.min(
            HISTORY_REQUESTS_PER_RUN,
            Math.max(0, ALARM_REQUEST_ALLOWANCE - (this.requestCount - requestsBefore)),
          );
          const budget = createRequestBudget(
            this.fetchImpl,
            limit,
            () => generation === this.alarmGeneration,
          );
          try {
            for (const [name, job] of Object.entries(league.backgroundJobs ?? {})) {
              if (!job.updateHistory || !budget.remaining()) continue;
              await job.updateHistory({
                docs: this.docs,
                storage: this.createJobStorage(name),
                createLoadSnapshot: this.createLoadSnapshot,
                identityLookup: this.identities?.lookup ?? null,
                recordIds: this.recordIds,
                env: this.env,
                claude: countClaudeCalls(this.claude, budget.spend),
                fetchImpl: budget.fetchImpl,
                remainingRequests: budget.remaining,
                now: this.now,
              });
            }
          } finally {
            await this.identities?.backfillWhenDue(
              this.docs,
              () => generation === this.alarmGeneration,
            );
          }
        })
        .catch((error) => {
          if (!(error instanceof RequestBudgetExhausted))
            console.error(`Filling history failed: ${describeError(error)}`);
        })
        .finally(() => {
          if (this.historyRun === history) {
            this.historyRun = null;
            this.historyGeneration = null;
          }
        });
      this.historyRun = history;
      this.historyGeneration = generation;
      this.ctx.waitUntil?.(history);
    }

    // The next run is set before this one starts, so a run that never ends can't stop the next. A
    // run marked as under way that this object isn't running was lost with an earlier one, as when
    // a deploy restarts it, so it runs again at once rather than at its next turn, but only once,
    // so a run that takes the object down each time waits for its turns.
    async startJobWhenDue(name, job, now) {
      const dueKey = nameJobDueKey(name);
      const dueAt = (await this.ctx.storage.get(dueKey)) ?? now;
      const isLost = await this.isRunLost(name);
      if (dueAt > now && !isLost) return dueAt;
      const nextAt = now + job.chooseDelay(now);
      await this.ctx.storage.put(dueKey, nextAt);
      if (!this.jobRuns.has(name))
        this.jobRuns.set(name, this.runJob(name, job, { isRerun: dueAt > now }));
      return nextAt;
    }

    // A lost run that was itself the rerun of a lost one waits for the job's next turn.
    async isRunLost(name) {
      if (this.jobRuns.has(name)) return false;
      const running = await this.ctx.storage.get(nameRunningKey(name));
      return running !== undefined && !running.isRerun;
    }

    async runJob(name, job, { isRerun }) {
      const runningKey = nameRunningKey(name);
      try {
        await this.ctx.storage.put(runningKey, { at: this.now(), isRerun });
        await job.updateStore({
          docs: this.docs,
          storage: this.createJobStorage(name),
          createLoadSnapshot: this.createLoadSnapshot,
          identityLookup: this.identities?.lookup ?? null,
          recordIds: this.recordIds,
          env: this.env,
          claude: this.claude,
          fetchImpl: this.fetchImpl,
          now: this.now,
          saveFeedFailures: (failures) => this.saveJobFeedFailures(name, failures),
        });
      } catch (error) {
        console.error(`The ${name} job failed: ${describeError(error)}`);
      }
      await this.ctx.storage
        .delete(runningKey)
        .catch((error) => console.error(`Ending the ${name} job failed: ${describeError(error)}`));
      this.jobRuns.delete(name);
    }

    createJobStorage(name) {
      const prefix = nameJobKey(name, "");
      const { storage } = this.ctx;
      return {
        get: (key) => storage.get(prefix + key),
        put: async (key, value) => {
          if (
            name === DETAIL_READS_JOB &&
            key.startsWith(DETAIL_ANSWER_PREFIX) &&
            this.identities
          ) {
            const prepared = await this.identities.prepareDetailWrite(prefix + key, value);
            await this.identities.publishDocument(
              prefix + key,
              prepared.document,
              undefined,
              prepared.failed,
            );
          } else await storage.put(prefix + key, value);
        },
        delete: async (key) => {
          const removed = await storage.delete(prefix + key);
          await this.identities?.forgetSource(prefix + key).catch(() => {});
          return removed;
        },
        list: async (keyPrefix) =>
          new Map(
            [...(await storage.list({ prefix: prefix + keyPrefix }))].map(([key, value]) => [
              key.slice(prefix.length),
              value,
            ]),
          ),
      };
    }

    webSocketMessage(socket, message) {
      const watching = readWatching(message);
      if (watching) socket.serializeAttachment({ watching });
    }

    // Answering a page's close ends the socket, so it no longer counts as a page that's open.
    webSocketClose(socket) {
      try {
        socket.close();
      } catch {
        // The runtime already ended it.
      }
    }

    slowWhenUnwatched(delay) {
      const isWatched = this.ctx.getWebSockets().length > 0;
      return isWatched ? delay : Math.max(delay, UNWATCHED_DELAY_MS);
    }

    async loadAndSaveSeason() {
      let snapshot;
      try {
        snapshot = await this.loadCurrentSnapshot();
      } catch (error) {
        const detail = describeError(error);
        await this.reminders.saveGames(null);
        await this.saveFeedFailures((failing) => ({
          ...listFailureReasons(failing),
          [LEAGUE_FEED]: detail,
        }));
        const delay = await this.recordFailure({ error: "upstream_error", detail });
        return { snapshot: null, delay };
      }
      return this.saveSeason(snapshot);
    }

    /** @param {Snapshot} snapshot @param {{ verify?: boolean }} [options] */
    async saveSeason(snapshot, { verify = false } = {}) {
      await this.saveFeedFailures(() => snapshot.failures ?? {});
      let before;
      try {
        before = await league.readUpdates(this.docs, snapshot.season);
        await league.saveSnapshot(this.docs, snapshot);
        await this.saveCurrentSeason(snapshot.season);
      } catch (error) {
        await this.reminders.saveGames(null);
        const delay = await this.recordFailure({ write: describeError(error) });
        return { snapshot: null, delay };
      }
      this.failures = 0;
      // The next update's `before` holds what this one saved, so notifying can't wait on the status.
      await this.notifyUpdates(before, snapshot);
      if (league.listReminderGames)
        await this.runReminders(() =>
          this.reminders.saveGames(league.listReminderGames(snapshot), verify),
        );
      await this.saveStatus(league.describeSnapshotStatus(snapshot));
      return { snapshot, delay: this.chooseNextPollDelay(snapshot) };
    }

    /** @param {Snapshot} snapshot */
    chooseNextPollDelay(snapshot) {
      const now = this.now();
      const feedDelay = Math.max(0, (snapshot.nextReadAt ?? Infinity) - now);
      return Math.min(league.choosePollDelay(snapshot, now), feedDelay);
    }

    // `listFailures` answers why each feed failing now does, from the feeds failing before.
    /** @param {(failing: Record<string, import("./feed-failures.js").FeedFailure>) => Record<string, string>} listFailures */
    async saveFeedFailures(listFailures) {
      const stored = await this.docs.read(LIVE_FEEDS_KEY);
      const failing = stored?.failing ?? {};
      const current = noteFeedFailures(failing, listFailures(failing), this.now());
      if (!isSameJson(failing, current))
        await this.docs.write(LIVE_FEEDS_KEY, { failing: current });
    }

    // A job's failing feeds replace those its last live run left, so a feed it no longer reads drops.
    /**
     * @param {string} name the job's
     * @param {Record<string, string>} failures why each of its feeds that failed this run did
     */
    async saveJobFeedFailures(name, failures) {
      const storage = this.createJobStorage(name);
      const failing = (await storage.get(JOB_FEEDS_KEY)) ?? {};
      const current = noteFeedFailures(failing, failures, this.now());
      if (!isSameJson(failing, current)) await storage.put(JOB_FEEDS_KEY, current);
    }

    /** @returns {Promise<Record<string, import("./feed-failures.js").FeedFailure>>} */
    async readFailingFeeds() {
      const jobs = await Promise.all(
        Object.keys(league.backgroundJobs ?? {}).map(async (name) =>
          nameJobFeeds(name, (await this.createJobStorage(name).get(JOB_FEEDS_KEY)) ?? {}),
        ),
      );
      return Object.assign({}, (await this.ctx.storage.get(LIVE_FEEDS_KEY))?.failing, ...jobs);
    }

    // Returns how long to wait before the next update.
    async updateSeason() {
      const { snapshot, delay } = await this.loadAndSaveSeason();
      if (snapshot) await this.refreshWatchedDetails(snapshot);
      return delay;
    }

    /** @param {Snapshot} snapshot */
    async refreshWatchedDetails(snapshot) {
      if (!this.loadDetails) return;
      const prefix = `${league.detailsCollection}/`;
      const paths = this.ctx.getWebSockets().flatMap((socket) => listWatched(socket) ?? []);
      const ids = new Set(
        paths.filter((path) => path.startsWith(prefix)).map((path) => path.slice(prefix.length)),
      );
      await Promise.all([...ids].map((id) => this.refreshDetails(id, snapshot)));
    }

    // A game's details that fail to load leave the ones saved, and never hold up the update.
    /** @param {string} id @param {Snapshot} snapshot */
    async refreshDetails(id, snapshot) {
      const key = `${league.detailsCollection}/${id}`;
      try {
        const stored = await this.docs.read(key);
        const details = await this.loadDetails(id, snapshot, stored);
        if (details)
          await this.updateDoc(key, (latest) =>
            mergeReadDetails(stored, details, latest, league.detailFields),
          );
      } catch (error) {
        console.error(`Reading ${key} failed: ${describeError(error)}`);
      }
    }

    async saveCurrentSeason(season) {
      const stored = await this.docs.read(CURRENT_SEASON_PATH);
      if (stored?.season !== season) await this.docs.write(CURRENT_SEASON_PATH, { season });
    }

    // A failed notification never holds up the next update.
    /** @param {Updates} before @param {Snapshot} snapshot */
    async notifyUpdates(before, snapshot) {
      try {
        const after = await league.readUpdates(this.docs, snapshot.season);
        const notifications = league.listNotifications({
          before,
          after,
          snapshot,
          now: this.now(),
        });
        if (!notifications.length) return;
        await this.push.sendToAll(notifications);
      } catch (error) {
        console.error(`Notifying failed: ${describeError(error)}`);
      }
    }

    async recordFailure(status) {
      const delay = RETRY_MS[Math.min(this.failures, RETRY_MS.length - 1)];
      this.failures += 1;
      await this.saveStatus(status);
      return delay;
    }

    // Stored so updates that stop can be diagnosed without the Worker's logs.
    async saveStatus(status) {
      const savedAt = this.now();
      const current = { ...BLANK_STATUS, ...league.statusFields, ...status };
      const stored = await this.docs.read(STATUS_PATH);
      if (!isSameStatus(stored, current))
        await this.docs.write(STATUS_PATH, { ...current, at: new Date(savedAt).toISOString() });
    }

    announceChange(path, data) {
      const message = JSON.stringify({ path, data });
      for (const socket of this.ctx.getWebSockets()) {
        if (!isWatching(socket, path)) continue;
        try {
          socket.send(message);
        } catch {
          // A socket that closed mid-send reconnects and reads the document again.
        }
      }
    }
  };
}

const findStore = (env) => env.STORE.get(env.STORE.idFromName("store"));

// Only the page's own origin talks to the store, so it gets no CORS headers.
export async function forwardToStore(request, env, storePath) {
  const url = new URL(request.url);
  url.pathname = storePath;
  try {
    return await findStore(env).fetch(new Request(url, request));
  } catch (error) {
    console.error(`Reaching the store failed: ${describeError(error)}`);
    return respondError(503, "store_unavailable", "Couldn't reach the store. Try again.");
  }
}

/**
 * The store's failing feeds and identity coverage, for the Worker's single reused health read.
 * Throws when the store does not answer.
 * @param {any} env the Worker's bindings
 * @returns {Promise<{ feeds: Record<string, import("./feed-failures.js").FeedFailure>, identity?: any }>}
 */
export const readStoreHealth = async (env) => await readStoreDoc(env, "health/status");

/**
 * A document the store keeps, as null when it has none, for the Worker's own reads.
 * @param {any} env the Worker's bindings
 * @param {string} key a document's path, as rosters/2026-NYL
 */
export async function readStoreDoc(env, key) {
  const response = await findStore(env).fetch(`https://store/store/${key}`);
  if (!response.ok) throw new Error(`The store answered ${response.status} for ${key}`);
  return (await response.json()).data;
}
