// How each record every store keeps, whatever its league, moves to another ID mode: a record of
// which games were read takes their new IDs and forgets one the ledger lacks, a raw feed keeps the
// vendor's IDs ingestion maps through the ledger, and a cached detail answer goes, to be read
// again under its new ID. A document only an earlier release kept goes too. A league's own records
// come first, from its identity policy.
import { CURRENT_SEASON_PATH } from "../page/store-path.js";
import {
  PAST_RETRY_PREFIX,
  SCHEDULE_KEY,
  nameCountKey,
  nameJobDueKey,
  nameRunningKey,
  readJobInnerKey,
} from "./background-job.js";
import { DETAIL_ANSWER_PREFIX } from "./detail-reads.js";
import { JOB_FEEDS_KEY, LIVE_FEEDS_KEY } from "./feed-failures.js";
import { nameStoredFeedKey } from "./feed-keeper.js";
import { FINAL_READS_PREFIX, FINALS_KEPT_PREFIX } from "./game-details-job.js";
import {
  REMINDER_FACTS_KEY,
  renameReminderGames,
  renameReminderReceipts,
} from "./game-reminders.js";
import {
  HIGHLIGHT_READS_PREFIX,
  HIGHLIGHTS_FILLED_PREFIX,
  HISTORY_READS_PREFIX,
} from "./highlights-job.js";
import { drop, keep, renameKeys } from "./identity-migration.js";
import { PHOTO_KEY_PREFIX } from "./news-photos.js";
import {
  NEWS_CARDS_KEY,
  NEWS_RULES_KEY,
  NEWS_STORY_PREFIX,
  NEWS_USAGE_PREFIX,
  RETIRED_NEWS_KEYS,
} from "./news-updater.js";
import { PUSH_RETIRED_PREFIX, PUSH_SIGNING_KEY, PUSH_SUBSCRIPTION_PREFIX } from "./push.js";

/** @typedef {import("./identity-migration.js").StoreRecordRename} StoreRecordRename */

const JOB_READS_PREFIXES = [FINAL_READS_PREFIX, HIGHLIGHT_READS_PREFIX, HISTORY_READS_PREFIX];
const JOB_KEPT_PREFIXES = [
  FINALS_KEPT_PREFIX,
  HIGHLIGHTS_FILLED_PREFIX,
  PAST_RETRY_PREFIX,
  nameCountKey(""),
  NEWS_STORY_PREFIX,
  NEWS_USAGE_PREFIX,
  PHOTO_KEY_PREFIX,
];
const JOB_KEPT_KEYS = new Set([JOB_FEEDS_KEY, NEWS_RULES_KEY]);
// A kept feed's record, under the digest of its name.
const FEED_DIGEST = /^[0-9a-f]{32}$/;
const KEPT_KEYS = new Set([
  CURRENT_SEASON_PATH,
  LIVE_FEEDS_KEY,
  NEWS_CARDS_KEY,
  PUSH_SIGNING_KEY,
  SCHEDULE_KEY,
]);
const KEPT_PREFIXES = [nameJobDueKey(""), nameRunningKey(""), nameStoredFeedKey("")];
const STATUS_SUFFIX = "/status";

/**
 * @param {string[]} prefixes
 * @returns {(key: string) => boolean}
 */
const startsWithAny = (prefixes) => (key) => prefixes.some((prefix) => key.startsWith(prefix));

/** @param {string} inner */
const isKeptJobRecord = (inner) =>
  JOB_KEPT_KEYS.has(inner) || FEED_DIGEST.test(inner) || startsWithAny(JOB_KEPT_PREFIXES)(inner);

/**
 * A rule for the records a background job keeps under its own key, whatever the job is named.
 * @param {(innerKey: string) => boolean} matchesInner
 * @param {StoreRecordRename["rename"]} rename
 * @returns {StoreRecordRename}
 */
function renameJobRecords(matchesInner, rename) {
  return {
    matches: (key) => {
      const inner = readJobInnerKey(key);
      return inner !== null && matchesInner(inner);
    },
    rename,
  };
}

/** @type {StoreRecordRename[]} */
export const STORE_RECORD_RENAMES = [
  renameJobRecords(startsWithAny(JOB_READS_PREFIXES), (key, reads, ids) => ({
    key,
    value: renameKeys(reads, (id) => ids.find("game", id)),
  })),
  renameJobRecords(isKeptJobRecord, keep),
  renameJobRecords((inner) => inner.startsWith(DETAIL_ANSWER_PREFIX), drop),
  { matches: (key) => RETIRED_NEWS_KEYS.includes(key), rename: drop },
  {
    matches: startsWithAny([PUSH_SUBSCRIPTION_PREFIX, PUSH_RETIRED_PREFIX]),
    rename: (key, device, ids) => ({
      key,
      value: renameReminderReceipts(device, (id) => ids.find("game", id)),
    }),
  },
  {
    matches: (key) => key === REMINDER_FACTS_KEY,
    rename: (key, facts, ids) => ({
      key,
      value: renameReminderGames(facts, (id) => /** @type {string} */ (ids.game(id))),
    }),
  },
  { matches: (key) => KEPT_KEYS.has(key) || key.endsWith(STATUS_SUFFIX), rename: keep },
  { matches: startsWithAny(KEPT_PREFIXES), rename: keep },
];
