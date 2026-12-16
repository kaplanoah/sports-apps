// The NBA's season as ESPN's scoreboards and standings tell it, adapted to app-owned records. ESPN
// draws no bracket, so the playoff series come from the playoff games and the standings.
import {
  BasketballSnapshot,
  validateSportsData,
} from "../../../../../shared/worker/sports-schema.js";
import * as BasketballSeason from "../../../../../shared/worker/basketball-season.js";
import { REGULATION_PERIODS } from "../../../page/js/periods.js";
import { nameSeries } from "#shared/playoff-rounds.js";
import { SNAPSHOT_VERSION, countWinsNeeded } from "../../../page/js/snapshot.js";
import { TEAMS } from "../../../page/js/teams.js";
import { listNbaGames, readStandings } from "./espn-season.js";

/** @type {BasketballSeason.BasketballLeague} */
const NBA = { teams: Object.keys(TEAMS), countWinsNeeded };

/**
 * @typedef {object} EspnReads
 * @property {any[]} months ESPN's scoreboards of the season's months, each null when not read
 * @property {any[]} days ESPN's day scoreboards read now
 * @property {{ conferences: any } | null} standings ESPN's conference standings, or null when not
 *   read
 */

/** @typedef {{ seed: number, slot: number }} PlayoffPlace */

/** @param {any} game */
const isSeasonGame = (game) => game.phase !== "preseason";

/**
 * ESPN's games of the season, its preseason's left out.
 * @param {any[]} months
 * @param {any[]} days
 */
export const listSeasonGames = (months, days) =>
  listNbaGames(months, days).games.filter(isSeasonGame);

/**
 * Whether ESPN lists the season's games, which it does once the league releases its schedule, and
 * whether one has started, before which the season has no standings.
 * @param {any[]} games ESPN's games of the season, its preseason's left out
 */
export const describeSeasonListing = (games) => ({
  listsSeason: games.length > 0,
  hasSeasonBegun: games.some((game) => game.state !== "pre"),
});

// The bracket lists each conference's first-round series from its top by the better seed in it, 1
// against 8, 4 against 5, 3 against 6, and 2 against 7, and the East's above the West's.
/** @type {Record<number, number>} */
const FIRST_ROUND_SLOTS = { 1: 1, 4: 2, 3: 3, 2: 4 };
/** @type {Record<string, number>} */
const CONFERENCE_SLOTS = { East: 0, West: 4 };
const FIRST_ROUND_SEED_SUM = 9;

// The play-in decides each conference's last two seeds after its standings are final, so only the
// better team of a first-round series, a top-four seed, takes its seed from its place in them.
/**
 * Each playoff team's seed and the place of its first-round series in the bracket.
 * @param {any[]} games the season's games
 * @param {any[]} standings
 * @returns {Map<string, PlayoffPlace>}
 */
function placePlayoffTeams(games, standings) {
  const rowByTeam = new Map(standings.map((row) => [row.team, row]));
  /** @type {Map<string, PlayoffPlace>} */
  const places = new Map();
  for (const game of games.filter((game) => game.round === 1)) {
    const rows = [rowByTeam.get(game.home.team), rowByTeam.get(game.away.team)];
    if (!rows[0] || !rows[1]) continue;
    const [better, other] = rows.sort(
      (first, second) => first.conferencePlace - second.conferencePlace,
    );
    const slot = FIRST_ROUND_SLOTS[better.conferencePlace];
    if (!slot) continue;
    const seriesSlot = slot + CONFERENCE_SLOTS[better.conference];
    places.set(better.team, { seed: better.conferencePlace, slot: seriesSlot });
    places.set(other.team, {
      seed: FIRST_ROUND_SEED_SUM - better.conferencePlace,
      slot: seriesSlot,
    });
  }
  return places;
}

// Each round's series takes the place of the two of the round before it that it follows.
/** @param {any} game @param {Map<string, PlayoffPlace>} places */
function nameGameSeries(game, places) {
  const slot = places.get(game.home.team)?.slot ?? places.get(game.away.team)?.slot;
  if (game.round === null || slot === undefined) return null;
  return nameSeries(game.round, Math.ceil(slot / 2 ** (game.round - 1)));
}

/**
 * A game of ESPN's as the app records it, by the store's id for it.
 * @param {any} game ESPN's game
 * @param {string} id
 * @param {number} season
 * @param {Map<string, PlayoffPlace>} places
 */
function readNbaGame(game, id, season, places) {
  const isPlayoff = BasketballSeason.isPlayoffGame(game);
  /** @param {any} side */
  const readSide = (side) => ({
    team: side.team,
    seed: isPlayoff ? (places.get(side.team)?.seed ?? null) : null,
    score: side.score,
    isInBonus: false,
  });
  return {
    id,
    season,
    isCupFinal: game.isCupFinal,
    round: game.round,
    series: nameGameSeries(game, places),
    number: game.number,
    start: game.start,
    state: game.state,
    status: game.status,
    isTimeSet: game.isTimeSet,
    period: game.period,
    clock: game.clock,
    isIfNeeded: isPlayoff && game.number > countWinsNeeded(game.round),
    away: readSide(game.away),
    home: readSide(game.home),
    ...(game.arena && { arena: game.arena }),
    ...(game.isNeutral && { isNeutral: true }),
  };
}

/**
 * Each series of the playoff games, with its wins, its winner, and its next game.
 * @param {any[]} playoffGames
 */
const countSeries = (playoffGames) =>
  BasketballSeason.countSeriesFromGames(playoffGames, countWinsNeeded).map((series) => ({
    ...series,
    nextGame: series.winner ? null : BasketballSeason.findNextGame(series.id, playoffGames),
  }));

/**
 * The reads ESPN didn't answer: its standings once the season has begun, or any of its months.
 * @param {EspnReads} responses
 * @param {boolean} hasSeasonBegun
 */
const listMissingReads = ({ months, standings }, hasSeasonBegun) => [
  ...(standings || !hasSeasonBegun ? [] : ["standings"]),
  ...(months.every(Boolean) ? [] : ["months"]),
];

/**
 * The season's record and schedule from ESPN's reads, each game by the store's id for ESPN's, and
 * leaving out a game the store has no id for yet. Without ESPN's standings, the saved ones seed the
 * playoffs.
 * @param {EspnReads} responses
 * @param {object} options
 * @param {number} options.season
 * @param {Map<string, string>} options.gameIds the store's id for each game, by ESPN's
 * @param {any[]} [options.savedStandings]
 * @param {number} [options.now]
 */
export function buildSnapshot(responses, { season, gameIds, savedStandings, now = Date.now() }) {
  const espn = listNbaGames(responses.months, responses.days);
  const read = readStandings(responses.standings, savedStandings);
  const standings = read.standings ?? savedStandings ?? [];
  const espnGames = espn.games.filter(isSeasonGame);
  const listing = describeSeasonListing(espnGames);
  const places = placePlayoffTeams(espnGames, standings);
  const listedGames = BasketballSeason.sortByStart(
    espnGames
      .filter((game) => gameIds.has(game.id))
      .map((game) =>
        readNbaGame(game, /** @type {string} */ (gameIds.get(game.id)), season, places),
      ),
  );
  const parts = BasketballSeason.describeSeasonParts(
    listedGames,
    countSeries(listedGames.filter(BasketballSeason.isPlayoffGame)),
    NBA,
  );
  return validateSportsData(BasketballSnapshot, {
    version: SNAPSHOT_VERSION,
    season,
    asOf: new Date(now).toISOString(),
    games: parts.games,
    nearestGames: parts.nearestGames,
    schedule: parts.schedule,
    series: parts.series,
    putOffStarts: parts.putOffStarts,
    standings,
    listsSeason: listing.listsSeason,
    missing: listMissingReads(responses, listing.hasSeasonBegun),
    rejected: espn.rejected + read.rejected,
  });
}

/**
 * How long the next update waits, from the playoff games and each team's nearest games.
 * @param {any} snapshot
 * @param {number} [now]
 */
export const choosePollDelay = (snapshot, now = Date.now()) =>
  BasketballSeason.choosePollDelay({
    games: [...(snapshot?.games ?? []), ...(snapshot?.nearestGames ?? [])],
    series: snapshot?.series,
    putOffStarts: snapshot?.putOffStarts,
    regulationPeriods: REGULATION_PERIODS,
    now,
  });
