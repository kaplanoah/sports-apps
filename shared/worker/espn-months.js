import { formatEspnDay, readEspnDayMonth, trimNetworkAnswer } from "./espn-adapter.js";
import { describeError } from "./responses.js";

// A league's ESPN scoreboard for each month of its season. A month's games and channels rarely
// change between reads, so each month is read again only every few hours, and a failed read waits
// just as long, keeping the last good answer. What it keeps goes in `storage`, since a Durable
// Object leaves memory between updates.

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
export const ESPN_MONTH_READ_MS = 6 * HOUR_MS;
// Raised whenever what a month keeps of ESPN's answer changes, so a kept answer without it reads
// again.
const EDITION = 4;

/** @param {string} month like 202612 */
export const nameEspnMonthKey = (month) => `networks:${month}`;

/** @param {number} ms */
export const formatEspnMonth = (ms) => readEspnDayMonth(formatEspnDay(ms));

/**
 * What a month keeps of its last read.
 * @typedef {{ edition?: number, readAt: number, answeredAt: number | null, data: any, failure: string | null }} KeptMonth
 */

// A game started late on a month's last night is still being played after midnight Eastern, so
// only a current-format answer read a day after the month ended is final, and kept for good.
/**
 * @param {KeptMonth} kept
 * @param {string} month
 */
const isFinalAnswer = (kept, month) =>
  kept.edition === EDITION &&
  kept.answeredAt !== null &&
  formatEspnMonth(kept.answeredAt - DAY_MS) > month;

/**
 * Reads a league's months from ESPN, each once every few hours until its answer is final.
 * @param {object} options
 * @param {(month: string) => Promise<any>} options.fetchMonth reads and checks ESPN's answer
 * @param {() => number} options.now
 * @param {import("./feed-keeper.js").FeedStorage} options.storage
 */
export function createEspnMonthReader({ fetchMonth, now, storage }) {
  /** @type {Map<string, KeptMonth | null>} */
  const kept = new Map();

  /** @param {KeptMonth | null | undefined} month */
  const hasOldEdition = (month) => !!month && month.edition !== EDITION && !month.failure;

  /** @param {string} month */
  function isDue(month) {
    const last = kept.get(month);
    if (!last || hasOldEdition(last)) return true;
    if (isFinalAnswer(last, month)) return false;
    return now() - last.readAt >= ESPN_MONTH_READ_MS;
  }

  /**
   * What reading a month now keeps, its last good answer standing in when the read fails.
   * @param {string} month
   * @param {KeptMonth | null | undefined} last
   * @returns {Promise<KeptMonth>}
   */
  async function fetchKeptMonth(month, last) {
    try {
      const data = trimNetworkAnswer(await fetchMonth(month));
      return { edition: EDITION, readAt: now(), answeredAt: now(), data, failure: null };
    } catch (error) {
      return {
        edition: last?.edition,
        readAt: now(),
        answeredAt: last?.answeredAt ?? null,
        data: last?.data ?? null,
        failure: describeError(error),
      };
    }
  }

  /** @param {string} month @param {boolean} verify */
  async function readMonth(month, verify) {
    const key = nameEspnMonthKey(month);
    if (!kept.has(month)) kept.set(month, await storage.get(key));
    const last = kept.get(month);
    // A reminder needs current listings, but a final month cannot change.
    if (!isDue(month) && (!verify || isFinalAnswer(/** @type {KeptMonth} */ (last), month)))
      return last?.data ?? null;
    const updated = await fetchKeptMonth(month, last);
    kept.set(month, updated);
    await storage
      .put(key, updated)
      .catch((error) => console.error(`Keeping ESPN's month failed: ${describeError(error)}`));
    return updated.data;
  }

  /**
   * Each month's answer, null for one that never answered, and why any month's last read failed.
   * @param {string[]} months
   * @param {boolean} [verify] whether to read again each month not yet final
   */
  async function readMonths(months, verify = false) {
    const answers = await Promise.all(months.map((month) => readMonth(month, verify)));
    const reasons = months.map((month) => kept.get(month)?.failure).filter(Boolean);
    return { answers, failure: reasons.length ? [...new Set(reasons)].join("; ") : null };
  }

  return { readMonths };
}
