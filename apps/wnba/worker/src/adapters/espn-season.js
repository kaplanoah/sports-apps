// The WNBA's season as ESPN's scoreboards and standings tell it, offered to the store as ESPN's
// answer for the parts of the season's record and schedule, which the store merges below the
// league's own.
import {
  BasketballGames,
  BasketballSeries,
  BasketballStandings,
  validateSportsData,
} from "../../../../../shared/worker/sports-schema.js";
import {
  ESPN_VENDOR,
  readEspnSeasonGames,
  readNetworkGames,
} from "../../../../../shared/worker/espn-adapter.js";
import { readEspnStandingsTables } from "../../../../../shared/worker/espn-standings.js";
import { listSeasonGames } from "../../../page/js/snapshot.js";
import { findTeamCodeByEspnId } from "../../../page/js/teams.js";
import { mapById } from "../../../page/js/nearest-games.js";
import {
  addEspnListings,
  applyEspnGame,
  describeSeasonParts,
  findSameDayEspnGame,
  hasBothTeams,
} from "./wnba.js";

/** @typedef {import("../../../../../shared/worker/identity.js").IdentityGuard} IdentityGuard */

export const STATE_ORDER = { pre: 0, live: 1, final: 2 };

/** @param {string} id */
export const nameGamePart = (id) => `games/${id}`;

// What the store adds to a game as it saves it isn't any source's, and association guards belong
// to internal reminder facts, never page-facing game documents.
/** @param {any} game */
export function readGamePart(game) {
  const { finalAt: _finalAt, identityGuards: _guards, ...part } = game;
  return part;
}

/**
 * @typedef {object} EspnSeasonReads
 * @property {any[]} months ESPN's scoreboards of the season's months, as the store keeps them
 * @property {any[]} days ESPN's day scoreboards, read now while the league's scoreboard isn't answering or a game is left live
 * @property {{ league: any, conferences: any } | null} standings ESPN's league-wide and conference
 *   standings, or null when not read
 * @property {any} record the season's record as saved, or null
 * @property {any} schedule the season's schedule as saved, or null
 */

/**
 * @typedef {object} EspnSeason
 * @property {any[]} games each game ESPN moved along
 * @property {Record<string, any>} recordParts
 * @property {Record<string, any>} scheduleParts
 * @property {Record<string, IdentityGuard[]>} guards each part's guards, the same for both
 *   documents
 * @property {number} rejected ESPN's games and standings rows it couldn't read
 */

// A month's copy can be hours old, so only a day read now says where a game under way stands.
/** @param {any[]} months @param {any[]} days */
function listEspnGames(months, days) {
  const monthly = readEspnSeasonGames(months, findTeamCodeByEspnId);
  const daily = readEspnSeasonGames(days, findTeamCodeByEspnId);
  const byId = mapById(monthly.records.filter((game) => game.state !== "live"));
  for (const game of daily.records) byId.set(game.id, game);
  return {
    games: [...byId.values()].filter(hasBothTeams),
    rejected: monthly.rejected + daily.rejected,
  };
}

/** @param {any} record @param {any} schedule */
const listSavedGames = (record, schedule) => listSeasonGames(record, schedule).map(readGamePart);

/** @param {any} side */
const isScored = (side) => typeof side.score === "number";

/** @param {any} side @param {any} espnSide */
const isSideChanged = (side, espnSide) =>
  espnSide.score !== side.score ||
  (espnSide.seriesWins !== null && espnSide.seriesWins !== side.seriesWins);

// ESPN tells a game's progress once it starts; before then the league's schedule says the rest.
// The schedule leaves out a final's period, so only what a fan reads of a game tells it changed.
/** @param {any} game @param {any} espnGame @param {any} copy ESPN's copy of the game */
const isFurtherOrNewer = (game, espnGame, copy) =>
  espnGame.state !== "pre" &&
  isScored(espnGame.home) &&
  isScored(espnGame.away) &&
  STATE_ORDER[espnGame.state] >= STATE_ORDER[game.state] &&
  (espnGame.state !== game.state ||
    espnGame.status !== game.status ||
    espnGame.clock !== game.clock ||
    copy.end !== game.end ||
    isSideChanged(game.home, espnGame.home) ||
    isSideChanged(game.away, espnGame.away));

/**
 * Each saved game ESPN moves further along, with ESPN's game and its copy of the saved one, which
 * takes the time ESPN logged its last play from `ends`.
 * @param {any[]} savedGames
 * @param {any[]} espnGames
 * @param {Map<string, string>} ends
 */
const listMovedGames = (savedGames, espnGames, ends) =>
  savedGames.flatMap((game) => {
    const espnGame = findSameDayEspnGame(game, espnGames);
    if (!espnGame) return [];
    const end = ends.get(game.id);
    const copy = { ...applyEspnGame(game, espnGame), ...(end && { end }) };
    return isFurtherOrNewer(game, espnGame, copy) ? [{ espnGame, copy }] : [];
  });

/**
 * Each saved game as ESPN's answer would leave it before any guard, ESPN's copy where ESPN moves it
 * further along and otherwise as saved: how the store watches a game the league's feeds may be
 * behind on.
 * @param {Pick<EspnSeasonReads, "months" | "days" | "record" | "schedule">} reads
 */
export function listEspnWatchedGames(reads) {
  const savedGames = listSavedGames(reads.record, reads.schedule);
  const espnGames = listEspnGames(reads.months, reads.days).games;
  const moved = mapById(listMovedGames(savedGames, espnGames, new Map()).map(({ copy }) => copy));
  return savedGames.map((game) => moved.get(game.id) ?? game);
}

/**
 * Each game ESPN moves further along than saved, with the guard of ESPN's association with it,
 * leaving out a game the store hasn't tied to ESPN's.
 * @param {any[]} savedGames
 * @param {any[]} espnGames
 * @param {Map<string, string>} ends
 * @param {any} lookup the store's identity lookup, or null
 */
async function listGuardedGames(savedGames, espnGames, ends, lookup) {
  if (!lookup) return new Map();
  const guarded = new Map();
  for (const { espnGame, copy } of listMovedGames(savedGames, espnGames, ends)) {
    const guard = await lookup.readEligible("game", ESPN_VENDOR, espnGame.id);
    if (guard?.internalId === copy.id) guarded.set(copy.id, { game: copy, guard });
  }
  return guarded;
}

// ESPN marks a team out of the playoffs "e", where the league writes "o", and a team in by a
// letter of its own for how, which the league's "x" stands for.
/** @param {string | null} clincher */
const readClinch = (clincher) => (!clincher ? null : clincher === "e" ? "o" : "x");

// A team's nearest game the record doesn't hold yet comes from the league's answer, which ESPN's
// can't vouch for, so ESPN changes the record's games, and which are nearest, only among those
// the record holds.
/** @param {any} record @param {string} id */
const isRecordGame = (record, id) =>
  [...(record?.games ?? []), ...(record?.nearestGames ?? [])].some((game) => game.id === id);

/**
 * @param {any[]} games
 * @param {Map<string, any>} guarded
 */
const listGuardedParts = (games, guarded) =>
  Object.fromEntries(
    games.filter((game) => guarded.has(game.id)).map((game) => [nameGamePart(game.id), game]),
  );

// The league adds teams from season to season, so each of ESPN's standings tables lists the teams
// the season's games name.
/** @param {any[]} games */
const listSeasonTeams = (games) => [
  ...new Set(
    games
      .filter((game) => !game.allStar)
      .flatMap((game) => [game.away.team, game.home.team])
      .filter(Boolean),
  ),
];

/**
 * ESPN's answer for the season's record and schedule: each game it moved along, the series and
 * each team's nearest games those games give, and its standings, guarded as the store merges them.
 * @param {EspnSeasonReads} reads
 * @param {any} lookup the store's identity lookup, or null
 * @param {Map<string, string>} [ends] when each game that ended while watched ended, by its id
 * @returns {Promise<EspnSeason>}
 */
export async function readEspnSeason(reads, lookup, ends = new Map()) {
  const espn = listEspnGames(reads.months, reads.days);
  const savedGames = listSavedGames(reads.record, reads.schedule);
  const guarded = await listGuardedGames(savedGames, espn.games, ends, lookup);
  const standings = readEspnStandingsTables(reads.standings, reads.record?.standings, {
    findTeam: findTeamCodeByEspnId,
    teams: listSeasonTeams(savedGames),
    readClinch,
  });
  /** @type {Record<string, any>} */
  const recordParts = {};
  /** @type {Record<string, any>} */
  const scheduleParts = {};
  /** @type {Record<string, IdentityGuard[]>} */
  const guards = {};
  if (guarded.size) {
    const listed = addEspnListings(
      savedGames.map((game) => guarded.get(game.id)?.game ?? game),
      readNetworkGames(reads.months, findTeamCodeByEspnId),
    );
    const savedSeries = reads.record?.series;
    const parts = describeSeasonParts(listed, savedSeries?.length ? savedSeries : null);
    validateSportsData(BasketballGames, parts.seasonGames);
    validateSportsData(BasketballSeries, parts.series);
    const recordGames = [...parts.games, ...parts.nearestGames].filter((game) =>
      isRecordGame(reads.record, game.id),
    );
    Object.assign(recordParts, listGuardedParts(recordGames, guarded), { series: parts.series });
    Object.assign(scheduleParts, listGuardedParts(parts.schedule, guarded));
    for (const [id, { guard }] of guarded) guards[nameGamePart(id)] = [guard];
    guards.series = [];
    const nearest = parts.nearestGames.map((game) => game.id);
    if (nearest.every((id) => isRecordGame(reads.record, id))) {
      recordParts.nearest = nearest;
      guards.nearest = [];
    }
  }
  if (standings.standings) {
    recordParts.standings = validateSportsData(BasketballStandings, standings.standings);
    guards.standings = [];
  }
  return {
    games: [...guarded.values()].map((entry) => entry.game),
    recordParts,
    scheduleParts,
    guards,
    rejected: espn.rejected + standings.rejected,
  };
}
