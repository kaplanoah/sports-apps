import { readFileSync } from "node:fs";
import {
  describeEspnBoxScore,
  listBoxScorePlayers,
} from "../worker/src/adapters/espn-box-score.js";

// What ESPN answered for Aces at Fever, Game 2, and Valkyries at Wings, Game 2, which the Wings won
// 108-100 in overtime: each game's day scoreboard and its summary.
export const ESPN_BOX_SCORES = JSON.parse(
  readFileSync(`${import.meta.dirname}/fixtures/2026-12-20-espn-box-scores.json`, "utf8"),
);

/**
 * ESPN's summary of a game of the fixture's, as if the game were still under way.
 * @param {string} id
 */
export function readLiveSummary(id) {
  const summary = structuredClone(ESPN_BOX_SCORES.games[id].summary);
  summary.header.competitions[0].status.type = { state: "in", completed: false };
  return summary;
}

/**
 * A store id for each player ESPN's summary names, as the identity ledger would mint one.
 * @param {any} summary
 */
export const mintPlayerIds = (summary) =>
  new Map(
    listBoxScorePlayers(summary).map(({ espnId }, place) => [
      espnId,
      `p_${String(place).padStart(12, "0")}`,
    ]),
  );

/**
 * The store's id of each player ESPN's summary names, by ESPN's id, as a box score the store made
 * from that summary names her.
 * @param {any} summary
 * @param {any} boxScore
 */
export function readServedPlayerIds(summary, boxScore) {
  const espnIds = listBoxScorePlayers(summary).map(({ espnId }) => espnId);
  const players = [...boxScore.away.players, ...boxScore.home.players];
  return new Map(players.map((player, place) => [espnIds[place], player.id]));
}

/**
 * A game's box score as the store serves it from ESPN's summary of it.
 * @param {string} id
 * @param {{ season?: number, isCupFinal?: boolean, round?: number | null }} [facts]
 */
export function readEspnBoxScore(id, facts = { season: 2026 }) {
  const { summary } = ESPN_BOX_SCORES.games[id];
  return describeEspnBoxScore(summary, { id, ...facts }, mintPlayerIds(summary));
}
