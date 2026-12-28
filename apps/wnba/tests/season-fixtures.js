import { readFileSync } from "node:fs";

// The season's record as the store kept it on the afternoon of Sep 30, 2026, early in the
// playoffs: once as its day's games alone named it and once with the whole season's schedule,
// with where ESPN said each game was on kept apart. The page reads the record, whatever source
// wrote it, so its tests read this rather than any source's answers.
const RECORDED = JSON.parse(
  readFileSync(`${import.meta.dirname}/fixtures/2026-09-30-afternoon-season.json`, "utf8"),
);

/** When the afternoon's record was kept, as an ISO time. */
export const AFTERNOON_NOW = RECORDED.now;

/** The Dream and Mystics' game of the afternoon's record, before it starts. */
export const TONIGHT_GAME_ID = "1042600132";

const LIVE_GAME_CLOCK = "5:10";

/** What the Games list reads for a game in the second quarter with 5:10 left. */
export const LIVE_GAME_STATUS = `Q2 ${LIVE_GAME_CLOCK}`;

/**
 * Puts a game under way in the second quarter, with 5:10 left.
 * @param {any} game
 */
export const putGameLive = (game) =>
  Object.assign(game, {
    state: "live",
    status: LIVE_GAME_STATUS,
    period: 2,
    clock: LIVE_GAME_CLOCK,
  });

/** The afternoon's record, a copy of its own for each caller. */
export const readAfternoonSeason = () => structuredClone(RECORDED.season);

/** The afternoon's record with the whole season's schedule, a copy of its own for each caller. */
export const readWholeSeason = () => structuredClone(RECORDED.wholeSeason);

/**
 * A record with where ESPN said each of its games was on.
 * @param {any} season
 */
export function addNetworks(season) {
  /** @param {any[]} games */
  const listNetworks = (games) =>
    games.map((game) =>
      RECORDED.networks[game.id] ? { ...game, networks: RECORDED.networks[game.id] } : game,
    );
  return {
    ...season,
    games: listNetworks(season.games),
    nearestGames: listNetworks(season.nearestGames),
  };
}
