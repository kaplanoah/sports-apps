// A game's details for its sheet, from the Worker, which answers from the store: the meetings that
// preview a game that hasn't started, from the schedule it keeps, and, read from ESPN for what the
// store doesn't keep yet, the box score of a game that has started, the score through it for its
// lead chart, and the highlights of one that's over.

import { SHEET_FETCH_TIMEOUT_MS } from "#shared/sheet-reads.js";
import { fetchFromWorker } from "#shared/worker-fetch.js";

// A box score read as a finger comes down on its game serves the sheet that opens on the tap.
const BOX_SCORE_REUSE_MS = 5 * 1000;
// The meetings change at most a few times a day, so a sheet opened again soon reuses them.
const PREVIEW_REUSE_MS = 10 * 60 * 1000;
// Highlights post over hours, so a sheet opened again in the next minute reuses them.
const HIGHLIGHTS_REUSE_MS = 60 * 1000;

/** @typedef {import("./games-view.js").Game} Game */

/**
 * A game's teams, as the Worker's reads name them.
 * @param {Game} game
 */
const nameTeams = (game) => ({
  away: /** @type {string} */ (game.away.team),
  home: /** @type {string} */ (game.home.team),
});

/**
 * The query that names a game to the Worker's reads of it, by its id, teams, and start.
 * @param {Game} game
 */
const nameGameQuery = (game) =>
  new URLSearchParams({
    id: game.id,
    ...nameTeams(game),
    start: /** @type {string} */ (game.start),
  });

/** @param {Game} game */
export function fetchBoxScore(game) {
  const query = nameGameQuery(game);
  query.set("season", String(game.season));
  return fetchFromWorker(`box-score?${query}`, {
    reuseMs: BOX_SCORE_REUSE_MS,
    timeoutMs: SHEET_FETCH_TIMEOUT_MS,
    isExpected: (body) => body.id === game.id,
  });
}

/** @param {Game} game */
export function fetchPreview(game) {
  const { season } = game;
  const { away, home } = nameTeams(game);
  const query = new URLSearchParams({ season: String(season), away, home });
  return fetchFromWorker(`preview?${query}`, {
    reuseMs: PREVIEW_REUSE_MS,
    timeoutMs: SHEET_FETCH_TIMEOUT_MS,
    isExpected: (body) => body.season === season && body.away === away && body.home === home,
  });
}

/** @param {Game} game */
export function fetchLead(game) {
  const { away, home, start } = game;
  return fetchFromWorker(`lead?${nameGameQuery(game)}`, {
    reuseMs: BOX_SCORE_REUSE_MS,
    timeoutMs: SHEET_FETCH_TIMEOUT_MS,
    isExpected: (body) =>
      body.away === away.team && body.home === home.team && body.start === start,
  });
}

/** @param {Game} game */
export function fetchHighlights(game) {
  return fetchFromWorker(`highlights?${nameGameQuery(game)}`, {
    reuseMs: HIGHLIGHTS_REUSE_MS,
    timeoutMs: SHEET_FETCH_TIMEOUT_MS,
    isExpected: (body) => body.id === game.id && Array.isArray(body.plays),
  });
}
