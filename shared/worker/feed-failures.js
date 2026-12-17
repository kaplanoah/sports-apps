import { describeError } from "./responses.js";

// Each update's feed failures and earliest retry or settling deadline, handed to the store.
// Which feeds have been failing, and why, are kept from each update and from each background job's
// live run, so the Worker's health can say so before a fan notices. A feed counts as failing from the first of its
// failed reads in a row, and only once that's FEED_FAILURE_MS old, so a moment's blip, which the
// next read clears, never reaches the health.

/** The document saying which of the league's feeds are failing, as of the last update. */
export const LIVE_FEEDS_KEY = "live/feeds";
/** Where a background job keeps which of its feeds are failing, as of its last run. */
export const JOB_FEEDS_KEY = "feeds";

export const FEED_FAILURE_MS = 15 * 60 * 1000;

// Collects the read status that both leagues hand their store after an update.
export function createFeedReadStatus() {
  /** @type {Record<string, string>} */
  const failures = {};
  let nextReadAt = Infinity;
  return {
    failures,
    /** @param {number} at */
    noteNextRead(at) {
      nextReadAt = Math.min(nextReadAt, at);
    },
    /** @param {string} name */
    noteFailure: (name) => (/** @type {string} */ reason) => {
      failures[name] = reason;
    },
    // Leaves a read that threw with no answer.
    /** @param {string} name */
    noteFailedRead: (name) => (/** @type {unknown} */ error) => {
      failures[name] = describeError(error);
      return null;
    },
    readStatus: () => ({ failures, ...(Number.isFinite(nextReadAt) && { nextReadAt }) }),
  };
}

// In the feeds' own order rather than the order they failed in, so the store's status doesn't
// change while the same feeds fail for the same reasons.
/**
 * Why each feed that didn't answer failed.
 * @param {Record<string, string>} failures
 * @param {string[]} order the league's feeds, in the order it names them
 */
export const describeFeedFailures = (failures, order) =>
  order
    .filter((name) => name in failures)
    .map((name) => `${name}: ${failures[name]}`)
    .join("; ");

/**
 * Since when a feed has failed, as an ISO time, and why it failed last.
 * @typedef {{ since: string, reason: string }} FeedFailure
 */

/**
 * The feeds failing after an update, each keeping when it began failing, from why each feed the
 * update read failed. A feed that answered, or that the update found no failure for, is dropped.
 * @param {Record<string, FeedFailure>} failing what the last update left
 * @param {Record<string, string>} failures why each feed that failed this time did
 * @param {number} now
 * @returns {Record<string, FeedFailure>}
 */
export function noteFeedFailures(failing, failures, now) {
  const at = new Date(now).toISOString();
  return Object.fromEntries(
    Object.entries(failures).map(([feed, reason]) => [
      feed,
      { since: failing[feed]?.since ?? at, reason },
    ]),
  );
}

/**
 * Why each feed failing does, as an update that read none of them finds them still failing.
 * @param {Record<string, FeedFailure>} failing
 * @returns {Record<string, string>}
 */
export const listFailureReasons = (failing) =>
  Object.fromEntries(Object.entries(failing).map(([feed, failure]) => [feed, failure.reason]));

/**
 * A background job's failing feeds, each named after its job, as `players.roster`, so health tells
 * them from the league's feeds the updates read.
 * @param {string} job
 * @param {Record<string, FeedFailure>} failing
 * @returns {Record<string, FeedFailure>}
 */
export const nameJobFeeds = (job, failing) =>
  Object.fromEntries(Object.entries(failing).map(([feed, failure]) => [`${job}.${feed}`, failure]));

/**
 * The feeds that have been failing for FEED_FAILURE_MS or longer.
 * @param {Record<string, FeedFailure>} failing
 * @param {number} now
 * @returns {Record<string, FeedFailure>}
 */
export const listLongFailures = (failing, now) =>
  Object.fromEntries(
    Object.entries(failing).filter(
      ([, failure]) => now - Date.parse(failure.since) >= FEED_FAILURE_MS,
    ),
  );
