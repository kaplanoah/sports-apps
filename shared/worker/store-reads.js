import { CURRENT_SEASON_PATH } from "../page/store-path.js";
import { NOT_AVAILABLE_YET, NOT_AVAILABLE_TITLE } from "../page/worker-error.js";
import { describeError, respondError } from "./responses.js";

// Documents read by store-owned detail services. A storage failure stops the read.

/**
 * Reads a document from the store, as null when it has none.
 * @typedef {(key: string) => Promise<any>} ReadDoc
 */

/**
 * The document the store keeps at `key`, or null when it keeps none.
 * @param {ReadDoc} readDoc
 * @param {string} key
 */
export const readKeptDoc = async (readDoc, key) => (await readDoc(key)) ?? null;

/**
 * The season the store keeps as current, or null before it keeps one.
 * @param {ReadDoc} readDoc
 * @returns {Promise<number | null>}
 */
export const readCurrentSeason = async (readDoc) =>
  (await readKeptDoc(readDoc, CURRENT_SEASON_PATH))?.season ?? null;

/**
 * The season a detail read asks for: the one its request names, or else the store's current one,
 * as a page that names none means. Answers why for a season that isn't one, or before the store
 * keeps one.
 * @param {import("./seasons.js").SeasonParam} seasonParam
 * @param {URLSearchParams} searchParams
 * @param {ReadDoc} readDoc
 * @returns {Promise<number | Response>}
 */
export async function readAskedSeason(seasonParam, searchParams, readDoc) {
  const named = seasonParam.readNamedSeason(searchParams);
  if (named === null) return respondError(400, "invalid_argument", seasonParam.rule);
  const season = named ?? (await readCurrentSeason(readDoc));
  return (
    season ?? respondError(503, "not_ready", "The store hasn't saved a season yet. Try again.")
  );
}

/**
 * Reads the season's documents and availability from one current-season read. The first document
 * establishes whether that season's requested data has been filled.
 * @param {ReadDoc} readDoc
 * @param {number | null | undefined} season an omitted season uses the store's current season
 * @param {string[]} keys
 */
export async function readSeasonDocs(readDoc, season, keys) {
  const kept = await Promise.all([...keys, CURRENT_SEASON_PATH].map((key) => readDoc(key)));
  const current = kept.at(-1)?.season;
  const requested = season ?? current;
  return {
    docs: kept.slice(0, -1),
    isCurrentSeason: requested === current,
    unavailable:
      current && requested < current && !kept[0]
        ? respondError(409, NOT_AVAILABLE_YET, NOT_AVAILABLE_TITLE)
        : null,
  };
}

/**
 * Counts a read of the league the store should have spared, which never holds up the sheet.
 * @param {string} what what was read, as an error names it
 * @param {() => Promise<void>} countLeagueRead
 */
export async function noteLeagueRead(what, countLeagueRead) {
  try {
    await countLeagueRead();
  } catch (error) {
    console.error(`Counting ${what} read from the league failed: ${describeError(error)}`);
  }
}
