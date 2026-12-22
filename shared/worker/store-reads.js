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
 * A season a detail read asks for, with the one the store keeps as current, or null before it keeps
 * one.
 * @typedef {{ season: number, current: number | null }} AskedSeason
 */

/**
 * The season a detail read asks for: the one its request names, or else the store's current one,
 * as a page that names none means. Answers why for a season that isn't one, or before the store
 * keeps one.
 * @param {import("./seasons.js").SeasonParam} seasonParam
 * @param {URLSearchParams} searchParams
 * @param {ReadDoc} readDoc
 * @returns {Promise<AskedSeason | Response>}
 */
export async function readAskedSeason(seasonParam, searchParams, readDoc) {
  const named = seasonParam.readNamedSeason(searchParams);
  if (named === null) return respondError(400, "invalid_argument", seasonParam.rule);
  const current = await readCurrentSeason(readDoc);
  const season = named ?? current;
  if (season === null)
    return respondError(503, "not_ready", "The store hasn't saved a season yet. Try again.");
  return { season, current };
}

/**
 * Reads a season's documents with its availability. The first document establishes whether that
 * season's requested data has been filled.
 * @param {ReadDoc} readDoc
 * @param {AskedSeason} asked
 * @param {string[]} keys
 */
export async function readSeasonDocs(readDoc, { season, current }, keys) {
  const docs = await Promise.all(keys.map((key) => readDoc(key)));
  return {
    docs,
    isCurrentSeason: season === current,
    unavailable:
      current !== null && season < current && !docs[0]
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
