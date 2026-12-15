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
  readEspnStandings,
  readNetworkGames,
} from "../../../../../shared/worker/espn-adapter.js";
import { findTeamCodeByEspnId } from "../../../page/js/teams.js";
import { addEspnListings, describeSeasonParts, findSameDayEspnGame, hasBothTeams } from "./wnba.js";

/** @typedef {import("../../../../../shared/worker/identity.js").IdentityGuard} IdentityGuard */

export const STATE_ORDER = { pre: 0, live: 1, final: 2 };

/** @param {string} id */
export const nameGamePart = (id) => `games/${id}`;

/**
 * @typedef {object} EspnSeasonReads
 * @property {any[]} months ESPN's scoreboards of the season's months, as the store keeps them
 * @property {any[]} days ESPN's scoreboards of yesterday and today, read now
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
  const byId = new Map(
    monthly.records.filter((game) => game.state !== "live").map((game) => [game.id, game]),
  );
  for (const game of daily.records) byId.set(game.id, game);
  return {
    games: [...byId.values()].filter(hasBothTeams),
    rejected: monthly.rejected + daily.rejected,
  };
}

// The record's copy of a game is fuller than the schedule's, which lists a game under way as it
// was before it started. Neither keeps what the store adds as it saves.
/** @param {any} record @param {any} schedule */
function listSavedGames(record, schedule) {
  const byId = new Map((schedule?.games ?? []).map((game) => [game.id, game]));
  for (const game of [...(record?.nearestGames ?? []), ...(record?.games ?? [])])
    byId.set(game.id, game);
  return [...byId.values()].map(({ finalAt: _finalAt, identityGuards: _guards, ...game }) => game);
}

/** @param {any} side */
const isScored = (side) => typeof side.score === "number";

// ESPN tells a game's progress once it starts; before then the league's schedule says the rest.
/** @param {any} game @param {any} espnGame */
const isFurtherOrNewer = (game, espnGame) =>
  espnGame.state !== "pre" &&
  isScored(espnGame.home) &&
  isScored(espnGame.away) &&
  STATE_ORDER[espnGame.state] >= STATE_ORDER[game.state] &&
  (espnGame.state !== game.state ||
    espnGame.status !== game.status ||
    espnGame.period !== game.period ||
    espnGame.clock !== game.clock ||
    espnGame.home.score !== game.home.score ||
    espnGame.away.score !== game.away.score);

/**
 * @param {any} side
 * @param {any} espnSide
 * @param {boolean} isPlayoff
 */
const readEspnSide = (side, espnSide, isPlayoff) => ({
  ...side,
  score: espnSide.score,
  seriesWins: isPlayoff ? espnSide.seriesWins : (side.seriesWins ?? null),
  isInBonus: false,
  timeouts: null,
});

/** @param {any} game @param {any} espnGame */
function applyEspnGame(game, espnGame) {
  const isPlayoff = game.round !== null;
  return {
    ...game,
    state: espnGame.state,
    status: espnGame.status,
    period: espnGame.period,
    clock: espnGame.state === "live" ? espnGame.clock : null,
    away: readEspnSide(game.away, espnGame.away, isPlayoff),
    home: readEspnSide(game.home, espnGame.home, isPlayoff),
  };
}

/**
 * Each game ESPN moves further along than saved, with the guard of ESPN's association with it,
 * leaving out a game the store hasn't tied to ESPN's.
 * @param {any[]} savedGames
 * @param {any[]} espnGames
 * @param {any} lookup the store's identity lookup, or null
 */
async function listGuardedGames(savedGames, espnGames, lookup) {
  if (!lookup) return new Map();
  const guarded = new Map();
  for (const game of savedGames) {
    const espnGame = findSameDayEspnGame(game, espnGames);
    if (!espnGame || !isFurtherOrNewer(game, espnGame)) continue;
    const guard = await lookup.readEligible("game", ESPN_VENDOR, espnGame.id);
    if (guard?.internalId === game.id)
      guarded.set(game.id, { game: applyEspnGame(game, espnGame), guard });
  }
  return guarded;
}

const CONFERENCES = { "Eastern Conference": "East", "Western Conference": "West" };

// ESPN marks a team out of the playoffs "e", where the league writes "o", and a team in by a
// letter of its own for how, which the league's "x" stands for.
/** @param {string | null} clincher */
const readClinch = (clincher) => (!clincher ? null : clincher === "e" ? "o" : "x");

/**
 * @param {any} row the league-wide row
 * @param {any} conferenceRow
 */
const readStandingsRow = (row, conferenceRow) => ({
  team: row.team,
  conference: CONFERENCES[conferenceRow.group],
  wins: row.wins,
  losses: row.losses,
  place: row.seed,
  conferencePlace: conferenceRow.seed,
  gamesBack: row.gamesBack,
  conferenceGamesBack: conferenceRow.gamesBack,
  clinch: readClinch(row.clincher),
  streak: row.streak,
  lastTen: row.lastTen,
  pointsFor: row.pointsFor,
  pointsAgainst: row.pointsAgainst,
  margin:
    row.pointsFor === null || row.pointsAgainst === null
      ? null
      : Math.round((row.pointsFor - row.pointsAgainst) * 10) / 10,
  home: row.home,
  road: row.road,
});

/** @param {any[]} standings */
const countGamesPlayed = (standings) =>
  (standings ?? []).reduce((total, row) => total + row.wins + row.losses, 0);

/**
 * The standings as the league's read them, from ESPN's league-wide and conference tables, when
 * they count more games played than the saved ones, and otherwise null.
 * @param {{ league: any, conferences: any } | null} answers
 * @param {any[] | undefined} savedStandings
 */
function readStandings(answers, savedStandings) {
  if (!answers) return { standings: null, rejected: 0 };
  const league = readEspnStandings(answers.league, findTeamCodeByEspnId);
  const conferences = readEspnStandings(answers.conferences, findTeamCodeByEspnId);
  const rejected = league.rejected + conferences.rejected;
  const byTeam = new Map(conferences.rows.map((row) => [row.team, row]));
  const rows = league.rows.filter((row) => row.team);
  const isWhole =
    rows.length > 0 &&
    rows.every((row) => CONFERENCES[byTeam.get(row.team)?.group] && row.seed !== null);
  if (!isWhole) return { standings: null, rejected };
  const standings = rows
    .map((row) => readStandingsRow(row, byTeam.get(row.team)))
    .sort((first, second) => first.place - second.place);
  const isNewer = countGamesPlayed(standings) > countGamesPlayed(savedStandings);
  return { standings: isNewer ? standings : null, rejected };
}

// A team's nearest game the record doesn't hold yet comes from the league's answer, which ESPN's
// can't vouch for, so ESPN changes which games are nearest only among those the record holds.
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

/**
 * ESPN's answer for the season's record and schedule: each game it moved along, the series and
 * each team's nearest games those games give, and its standings, guarded as the store merges them.
 * @param {EspnSeasonReads} reads
 * @param {any} lookup the store's identity lookup, or null
 * @returns {Promise<EspnSeason>}
 */
export async function readEspnSeason(reads, lookup) {
  const espn = listEspnGames(reads.months, reads.days);
  const savedGames = listSavedGames(reads.record, reads.schedule);
  const guarded = await listGuardedGames(savedGames, espn.games, lookup);
  const standings = readStandings(reads.standings, reads.record?.standings);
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
    Object.assign(recordParts, listGuardedParts([...parts.games, ...parts.nearestGames], guarded), {
      series: parts.series,
    });
    Object.assign(scheduleParts, listGuardedParts(parts.schedule, guarded));
    for (const [id, { guard }] of guarded) guards[nameGamePart(id)] = [guard];
    guards.series = [];
    const nearest = parts.nearestGames.map((game) => game.id);
    if (nearest.every((id) => isRecordGame(reads.record, id) || guarded.has(id))) {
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
