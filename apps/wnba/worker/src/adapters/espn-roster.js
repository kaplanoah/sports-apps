import {
  ESPN_VENDOR,
  nameEspnRosterRequest as nameRosterRequest,
  readEspnRoster,
} from "../../../../../shared/worker/espn-adapter.js";
import { readNameLetters } from "../../../../../shared/worker/player-name.js";
import { TEAMS } from "../../../page/js/teams.js";
import { fetchEspnJson, readRequiredTable } from "../wnba.js";
import { ESPN_SPORT } from "./wnba.js";

// While the league refuses a team's roster, ESPN's stands in, written as the league writes its
// own, so the roster reads the same whichever answered. Each of ESPN's players takes the league's
// id, and with it the league's facts on her, so a roster with anyone the league doesn't list
// stands in for none.

const MONTHS = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];

/** @typedef {ReturnType<typeof readEspnRoster>} EspnRoster */

/**
 * @param {string} team
 * @param {number} season
 */
export const nameEspnRosterRequest = (team, season) =>
  nameRosterRequest(ESPN_SPORT, String(TEAMS[team].espnId), season);

/**
 * A team's roster for a season, as ESPN answers it.
 * @param {(input: string, init: object) => Promise<Response>} fetchImpl
 * @param {string} team
 * @param {number} season
 */
export const fetchEspnRoster = async (fetchImpl, team, season) =>
  readEspnRoster(await fetchEspnJson(fetchImpl, nameEspnRosterRequest(team, season), null));

/**
 * Each player the league lists, by the letters of her name.
 * @param {Record<string, any>[]} listed
 * @returns {Map<string, string[]>}
 */
function groupByName(listed) {
  /** @type {Map<string, string[]>} */
  const byName = new Map();
  for (const row of listed) {
    const name = readNameLetters(`${row.PLAYER_FIRST_NAME} ${row.PLAYER_LAST_NAME}`);
    byName.set(name, [...(byName.get(name) ?? []), String(row.PERSON_ID)]);
  }
  return byName;
}

/**
 * The league's id for a player by her name: the one player the league lists by it, or, where it
 * lists more than one, the one of them the team's saved roster holds.
 * @param {EspnRoster["players"][number]} player
 * @param {Map<string, string[]>} byName
 * @param {Set<string>} keptIds
 */
function findIdByName(player, byName, keptIds) {
  const ids = byName.get(readNameLetters(`${player.firstName} ${player.lastName}`)) ?? [];
  const candidates = ids.length > 1 ? ids.filter((id) => keptIds.has(id)) : ids;
  return candidates.length === 1 ? candidates[0] : null;
}

/**
 * The league's id for each of ESPN's players, in ESPN's order: the one ESPN's association with her
 * guards, when the league lists it, and otherwise the one her name finds. Null when a player has
 * none, or two players would share one.
 * @param {EspnRoster} roster
 * @param {object} reads
 * @param {any} reads.playerList every player the league has had, as the league answers it
 * @param {any} reads.kept the team's roster the store keeps, or null
 * @param {any} reads.lookup the store's identity lookup, or null
 */
export async function mapEspnPlayers(roster, { playerList, kept, lookup }) {
  const listed = readRequiredTable(playerList, "PlayerIndex");
  const listedIds = new Set(listed.map((row) => String(row.PERSON_ID)));
  const byName = groupByName(listed);
  const keptIds = new Set((kept?.players ?? []).map((/** @type {any} */ player) => player.id));
  const ids = [];
  for (const player of roster.players) {
    const guard = await lookup?.readEligible("player", ESPN_VENDOR, player.id);
    const id = listedIds.has(guard?.internalId)
      ? guard.internalId
      : findIdByName(player, byName, keptIds);
    if (!id) return null;
    ids.push(id);
  }
  return new Set(ids).size === ids.length ? ids : null;
}

/** @param {number | null} inches */
const formatHeight = (inches) => (inches ? `${Math.floor(inches / 12)}-${inches % 12}` : null);

// The league writes a birthday as MAR 02, 1997.
/** @param {string | null} birthday as YYYY-MM-DD */
function formatBirthday(birthday) {
  if (!birthday) return null;
  const [year, month, day] = birthday.split("-");
  return `${MONTHS[Number(month) - 1]} ${day}, ${year}`;
}

/**
 * ESPN's roster written as the league's answer, each player under the league's id `ids` gives her.
 * @param {EspnRoster} roster
 * @param {string[]} ids
 */
export const describeEspnLeagueRoster = (roster, ids) => ({
  resultSets: [
    {
      name: "CommonTeamRoster",
      headers: ["PLAYER_ID", "PLAYER", "NUM", "POSITION", "HEIGHT", "BIRTH_DATE"],
      rowSet: roster.players.map((player, index) => [
        Number(ids[index]),
        player.displayName,
        player.jersey,
        player.position,
        formatHeight(player.inches),
        formatBirthday(player.birthday),
      ]),
    },
    {
      name: "Coaches",
      headers: ["COACH_TYPE", "COACH_NAME"],
      rowSet: roster.coach ? [["Head Coach", roster.coach]] : [],
    },
  ],
});
