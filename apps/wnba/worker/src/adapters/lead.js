import { createReusedLoader } from "../../../../../shared/worker/upstream.js";
import { isRecordId } from "../../../../../shared/page/store-path.js";
import {
  ESPN_VENDOR,
  findEventId as findEspnEventId,
  describeBasketballLead,
  nameEspnSummaryRequest,
} from "../../../../../shared/worker/espn-adapter.js";
import { OVERTIME_SECONDS, QUARTER_SECONDS, REGULATION_PERIODS } from "../../../page/js/periods.js";
import { findTeamCodeByEspnId, TEAMS } from "../../../page/js/teams.js";

import { ESPN_DAY_REQUEST, ESPN_SPORT, formatEspnDay } from "./wnba.js";
import { fetchEspnDay, fetchEspnJson } from "../wnba.js";

// A live game's plays change with every basket.
const SUMMARY_CACHE_SECONDS = 15;
export const GAME_PARAMETERS = ["id", "away", "home", "start"];

/** @param {string} start */
const formatGameDay = (start) => formatEspnDay(Date.parse(start));

/** @param {string} start */
export const nameScoreboardRequest = (start) => ESPN_DAY_REQUEST(formatGameDay(start));

/** @param {string} eventId */
export const nameSummaryRequest = (eventId) => nameEspnSummaryRequest(ESPN_SPORT, eventId);

export const findEventId = (scoreboard, teams) =>
  findEspnEventId(scoreboard, teams, findTeamCodeByEspnId);
export const describeLead = (summary) =>
  describeBasketballLead(summary, {
    regulationPeriods: REGULATION_PERIODS,
    quarterSeconds: QUARTER_SECONDS,
    overtimeSeconds: OVERTIME_SECONDS,
  });

/**
 * The game a sheet's read names by its id, teams, and start, or null when it names none.
 * @param {URLSearchParams} searchParams
 */
export function readGame(searchParams) {
  const [id, away, home, start] = GAME_PARAMETERS.map((name) => searchParams.get(name) ?? "");
  const isValid =
    isRecordId("game", id) &&
    Object.hasOwn(TEAMS, away) &&
    Object.hasOwn(TEAMS, home) &&
    away !== home &&
    Number.isFinite(Date.parse(start));
  return isValid ? { id, away, home, start } : null;
}

export { readEndTime } from "../../../../../shared/worker/espn-adapter.js";

const SCOREBOARD_REUSE_MS = 15000;

/**
 * Reads ESPN's summary of a game, finding its event by the store's ESPN association with the game,
 * or, without one or while the ledger fails, on a briefly reused day scoreboard.
 * @param {{ fetchImpl?: (input: string, init: object) => Promise<Response>, identityLookup?: ReturnType<typeof import("../../../../../shared/worker/identity.js").createIdentityLookup> | null }} [options]
 */
export function createEspnGameReader({
  fetchImpl = (input, init) => fetch(input, init),
  identityLookup = null,
} = {}) {
  const loadDay = createReusedLoader(
    (day) => fetchEspnDay(fetchImpl, day),
    SCOREBOARD_REUSE_MS,
    () => Date.now(),
  );

  /**
   * The game's ESPN event by its association in the ledger, or null without one or while the
   * ledger fails, either of which leaves the day's scoreboard to find it.
   * @param {string | undefined} gameId
   */
  async function readAssociatedEventId(gameId) {
    if (!gameId || !identityLookup) return null;
    try {
      return (await identityLookup.readVendorId("game", ESPN_VENDOR, gameId)) ?? null;
    } catch {
      return null;
    }
  }

  /** @param {{ id?: string, away: string, home: string, start: string }} game */
  async function findGameEventId(game) {
    const associated = await readAssociatedEventId(game.id);
    if (associated) return associated;
    const scoreboard = await loadDay(formatGameDay(game.start));
    return findEventId(scoreboard, game);
  }

  return {
    /**
     * The game's summary, or null when ESPN has no such game that day.
     * @param {{ id?: string, away: string, home: string, start: string }} game
     */
    async fetchSummary(game) {
      const eventId = await findGameEventId(game);
      return (
        eventId && fetchEspnJson(fetchImpl, nameSummaryRequest(eventId), SUMMARY_CACHE_SECONDS)
      );
    },
  };
}

/** @typedef {ReturnType<typeof createEspnGameReader>} EspnGameReader */

/**
 * A game's lead from ESPN's summary of it, or null when ESPN has no such game that day.
 * @param {{ away: string, home: string, start: string }} game
 * @param {any} summary ESPN's game summary, or null
 */
export const describeGameLead = (game, summary) =>
  summary
    ? { away: game.away, home: game.home, start: game.start, ...describeLead(summary) }
    : null;
