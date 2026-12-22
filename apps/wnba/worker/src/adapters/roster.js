import {
  BasketballRoster,
  validateSportsData,
} from "../../../../../shared/worker/sports-schema.js";
import { readNameLetters } from "../../../../../shared/worker/player-name.js";
import { TEAMS } from "../../../page/js/teams.js";

/**
 * Where the store keeps a team's roster for a season.
 * @param {number} season
 * @param {string} team
 */
export const nameRosterKey = (season, team) => `rosters/${season}-${team}`;

/** @param {number | null} inches */
const formatHeight = (inches) => (inches ? `${Math.floor(inches / 12)}'${inches % 12}"` : null);

/**
 * Her age on a day.
 * @param {string | null} birthday as YYYY-MM-DD
 * @param {Date} on
 */
function measureAge(birthday, on) {
  if (!birthday) return null;
  const [year, month, day] = birthday.split("-").map(Number);
  const onMonth = on.getUTCMonth() + 1;
  const hasHadBirthday = onMonth > month || (onMonth === month && on.getUTCDate() >= day);
  return on.getUTCFullYear() - year - (hasHadBirthday ? 0 : 1);
}

/**
 * A rookie's first season, from ESPN's count of the seasons she has played, which counts a season
 * only once it is over: none for a player who has played this season makes this her first. A
 * count of more says only how many seasons she played, not since when, as a season she sat out
 * counts for none, so it gives no first season.
 * @param {number} season
 * @param {number | null} seasonsPlayed
 * @param {boolean} hasPlayed whether she has played a game this season
 */
const readRookieDebut = (season, seasonsPlayed, hasPlayed) =>
  seasonsPlayed === 0 && hasPlayed ? season : null;

/** @param {{ firstName: string, lastName: string }} names @param {Map<string, any>} outByName */
const readOut = (names, outByName) =>
  outByName.get(readNameLetters(`${names.firstName} ${names.lastName}`)) ?? null;

/** @typedef {import("./espn-roster.js").EspnRoster} EspnRoster */

/**
 * @param {EspnRoster["players"][number]} player
 * @param {object} context
 * @param {number} context.season
 * @param {Map<string, string>} context.ids the store's id for each of ESPN's players
 * @param {Map<string, number>} context.debuts each first season the store already keeps, by the
 *   store's id
 * @param {Set<string>} context.played the store's ids of every player who has played this season
 * @param {Map<string, any>} context.outByName
 * @param {Map<string, any>} context.keptPlayers the team's players on the roster the store keeps,
 *   by the store's id
 * @param {Date} context.today
 */
function describePlayer(player, { season, ids, debuts, played, outByName, keptPlayers, today }) {
  const id = ids.get(player.id) ?? null;
  const names = { firstName: player.firstName, lastName: player.lastName };
  const kept = id ? keptPlayers.get(id) : undefined;
  const hasHome = player.college !== null || player.country !== null;
  return {
    id,
    number: player.jersey,
    ...names,
    position: player.position,
    height: formatHeight(player.inches),
    age: measureAge(player.birthday, today),
    college: hasHome ? player.college : (kept?.college ?? null),
    country: hasHome ? player.country : (kept?.country ?? null),
    out: readOut(names, outByName),
    debut:
      (id && debuts.get(id)) ??
      readRookieDebut(season, player.seasonsPlayed, id !== null && played.has(id)),
  };
}

/**
 * A team's roster for the current season from ESPN's, each player under the store's id for her.
 * A player ESPN gives neither a college nor a country keeps the one her saved entry gives, since
 * neither changes. A player whose facts don't read keeps her entry on the saved roster, and fails
 * the roster without one.
 * @param {object} reads
 * @param {string} reads.team
 * @param {number} reads.season
 * @param {EspnRoster} reads.espnRoster
 * @param {Map<string, string>} reads.ids the store's id for each of ESPN's players, by ESPN's
 * @param {Map<string, number>} reads.debuts each first season the store already keeps, by the
 *   store's id
 * @param {Set<string>} reads.played the store's ids of every player who has played this season
 * @param {import("../injuries.js").OutPlayer[]} reads.outPlayers the team's players ESPN lists as
 *   out
 * @param {number} reads.now
 * @param {any} [reads.kept] the team's roster the store keeps, or null
 * @param {(error: unknown, id: string | null) => void} reads.onPlayerFailure
 */
export function describeRoster({
  team,
  season,
  espnRoster,
  ids,
  debuts,
  played,
  outPlayers,
  now,
  kept,
  onPlayerFailure,
}) {
  const outByName = new Map(outPlayers.map(({ name, ...out }) => [name, out]));
  const keptPlayers = new Map(
    (kept?.players ?? []).map((/** @type {any} */ player) => [player.id, player]),
  );
  const context = { season, ids, debuts, played, outByName, keptPlayers, today: new Date(now) };
  const players = espnRoster.players.map((player) => {
    const described = describePlayer(player, context);
    try {
      return validateSportsData(BasketballRoster.shape.players.element, described);
    } catch (error) {
      const saved = described.id ? keptPlayers.get(described.id) : undefined;
      if (!saved) throw error;
      onPlayerFailure(error, described.id);
      return { ...saved, out: readOut(saved, outByName) };
    }
  });
  return validateSportsData(BasketballRoster, {
    team,
    season,
    coach: espnRoster.coach,
    players,
  });
}

/**
 * The team a request names, or null when it names none of the league's.
 * @param {URLSearchParams} searchParams
 */
export function readTeam(searchParams) {
  const team = searchParams.get("team") ?? "";
  return Object.hasOwn(TEAMS, team) ? team : null;
}
