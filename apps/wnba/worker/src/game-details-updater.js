import {
  createBoxScoreReader,
  describeBoxScoreGame,
  isFinalBoxScore,
} from "./adapters/box-score.js";
import { createEspnGameReader, describeGameLead } from "./adapters/lead.js";
import { listSeasonGames } from "../../page/js/snapshot.js";
import { nameSeasonPath } from "../../../../shared/page/store-path.js";
import { GAME_DETAIL_FIELDS, nameGameDetailsKey } from "./store-docs.js";
import { createGameDetailsJob, nameReadsKey } from "../../../../shared/worker/game-details-job.js";

// Keeps each finished game's box score and lead from ESPN's summary of it, as the shared job reads
// each final (game-details-job.js), until ESPN has caught up: a season's playoff games and each
// team's last, newest first. A final whose box score the store keeps but ESPN doesn't yet give as
// final is read every hour until it does, since the players' game logs and the season's overtimes
// count only a final box score.

const NO_DETAILS = Object.fromEntries(GAME_DETAIL_FIELDS.map((field) => [field, null]));
// Where the WNBA's own job kept each season's reads, before the shared job kept them.
const OWN_READS_PREFIX = "reads:";
// The collection that kept ESPN's event for each game, which the identity ledger names alone.
export const RETIRED_MATCHES = "espnMatches";

/** @typedef {import("../../../../shared/worker/season-store.js").JobContext} JobContext */

/**
 * A season's finals, newest first.
 * @param {JobContext} context
 * @param {number} year
 */
async function listFinals(context, year) {
  const season = await context.docs.read(nameSeasonPath(year));
  if (!Array.isArray(season?.games)) return [];
  return listSeasonGames(season, null)
    .filter((/** @type {any} */ game) => game.state === "final")
    .sort(
      (/** @type {any} */ first, /** @type {any} */ second) =>
        Date.parse(second.start) - Date.parse(first.start),
    );
}

/**
 * Whether the store keeps a box score of the final that isn't yet a final one. A final it keeps
 * none of is read for two hours, as any final is, then left.
 * @param {any | null} details
 */
const isUnfinished = (details) => details?.boxScore != null && !isFinalBoxScore(details.boxScore);

/** @param {PromiseSettledResult<any>} result */
const readAnswer = (result) => (result.status === "fulfilled" ? result.value : null);

/**
 * Whether ESPN answered with a final box score, and with a lead that's over, or that it has no such
 * game.
 * @param {PromiseSettledResult<any>} boxScore
 * @param {PromiseSettledResult<any>} lead
 */
const isWhole = (boxScore, lead) =>
  readAnswer(boxScore)?.state === "final" &&
  lead.status === "fulfilled" &&
  (lead.value?.isOver ?? true);

/**
 * A game's box score and lead, each kept as stored when it didn't answer.
 * @param {JobContext} context
 * @param {any} final the game as the store keeps it in its season
 * @param {any} stored
 */
async function readDetails(context, final, stored) {
  const { fetchImpl, recordIds, identityLookup } = context;
  const game = describeBoxScoreGame(final, final.season);
  const espnGames = createEspnGameReader({ fetchImpl, identityLookup });
  const readBoxScore = createBoxScoreReader({ recordIds, espnGames });
  const summary = espnGames.fetchSummary(game);
  const [boxScore, lead] = await Promise.allSettled([
    readBoxScore(game, () => summary),
    summary.then((read) => describeGameLead(game, read)),
  ]);
  if (boxScore.status === "rejected" && lead.status === "rejected") throw boxScore.reason;
  const kept = stored ?? NO_DETAILS;
  return {
    details: {
      boxScore: readAnswer(boxScore) ?? kept.boxScore,
      lead: readAnswer(lead) ?? kept.lead,
    },
    isWhole: isWhole(boxScore, lead),
  };
}

/**
 * Moves each season's reads from where the WNBA's own job kept them to where the shared job does,
 * so a final read before isn't read again.
 * @param {JobContext["storage"]} storage
 */
async function moveOwnReads(storage) {
  for (const [key, reads] of await storage.list(OWN_READS_PREFIX)) {
    const sharedKey = nameReadsKey(Number(key.slice(OWN_READS_PREFIX.length)));
    if ((await storage.get(sharedKey)) === undefined) await storage.put(sharedKey, reads);
    await storage.delete(key);
  }
}

/** @param {JobContext["docs"]} docs */
async function removeRetiredMatches(docs) {
  for (const match of await docs.list(RETIRED_MATCHES))
    await docs.remove(`${RETIRED_MATCHES}/${match.id}`);
}

/** @returns {import("../../../../shared/worker/season-store.js").BackgroundJob} */
export function createWnbaGameDetailsJob() {
  const job = createGameDetailsJob({
    listFinals,
    readDetails,
    isUnfinished,
    nameKey: nameGameDetailsKey,
    detailFields: GAME_DETAIL_FIELDS,
  });
  return {
    chooseDelay: job.chooseDelay,
    async updateStore(context) {
      await moveOwnReads(context.storage);
      await removeRetiredMatches(context.docs);
      await job.updateStore(context);
    },
  };
}
