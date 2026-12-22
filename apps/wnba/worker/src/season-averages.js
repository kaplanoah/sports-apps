import { TEAMS } from "../../page/js/teams.js";

// Every player's averages a game, for her team's Roster, and each team's leading scorers, worked
// out from the season's totals, the one read each player's sheet is worked out from too, with the
// same math, so a Roster, the leading scorers, and a sheet show the same numbers. The player job
// saves both from each read of the totals (player-updater.js): the averages in `averages/<year>`,
// and the leading scorers in the season's record.

// A team's sheet and a game's preview each show a team's leading five.
const LEADERS_PER_TEAM = 5;

/**
 * Where the store keeps every player's averages for a season.
 * @param {number} year
 */
export const nameAveragesKey = (year) => `averages/${year}`;

/**
 * @typedef {object} PlayerAverages
 * @property {string} team
 * @property {string} id the store's id for her
 * @property {string} firstName
 * @property {string} lastName
 * @property {number} games
 * @property {number} minutes
 * @property {number} points
 * @property {number} rebounds
 * @property {number} assists
 * @property {number | null} fieldGoalShare
 */

/**
 * Her number a game of a total, or null before she has played or for a column her totals lack.
 * @param {string} total
 * @returns {(row: Record<string, number>) => number | null}
 */
export const readPerGame = (total) => (row) =>
  row.GP > 0 && row[total] != null ? row[total] / row.GP : null;

/**
 * The share of her attempts she made, or null when she took none.
 * @param {string} made
 * @param {string} attempted
 * @returns {(row: Record<string, number>) => number | null}
 */
export const readShare = (made, attempted) => (row) =>
  row[attempted] > 0 ? row[made] / row[attempted] : null;

/**
 * Her averages a game from her totals, as her sheet and her team's Roster both show them, for a
 * player who has played.
 * @param {Record<string, number>} row
 */
export const averageTotals = (row) => ({
  minutes: /** @type {number} */ (readPerGame("MIN")(row)),
  points: /** @type {number} */ (readPerGame("PTS")(row)),
  rebounds: /** @type {number} */ (readPerGame("REB")(row)),
  assists: /** @type {number} */ (readPerGame("AST")(row)),
});

/**
 * A player's regular season, under the store's id for her and the team she plays for, or null
 * where her source names no team of the league.
 * @typedef {object} SeasonPlayer
 * @property {string} id
 * @property {string | null} team
 * @property {string} firstName
 * @property {string} lastName
 * @property {Record<string, number>} totals her season's totals, as her numbers keep them
 */

/**
 * Every player who has played this season for a team of the league, with her averages a game.
 * @param {SeasonPlayer[]} players
 * @returns {PlayerAverages[]}
 */
export const describeAverages = (players) =>
  players.flatMap(({ id, team, firstName, lastName, totals }) =>
    team && totals.GP > 0
      ? [
          {
            team,
            id,
            firstName,
            lastName,
            games: totals.GP,
            ...averageTotals(totals),
            fieldGoalShare: readShare("FGM", "FGA")(totals),
          },
        ]
      : [],
  );

/**
 * Every player's averages a season as the store keeps them.
 * @param {number} year
 * @param {SeasonPlayer[]} players
 */
export const describeAveragesDoc = (year, players) => ({
  year,
  players: describeAverages(players),
});

/**
 * A team's best scorers by points a game. A player who has missed most of the team's games
 * doesn't lead it, however well she scores.
 * @param {PlayerAverages[]} averages
 * @param {string} team
 */
function listTeamLeaders(averages, team) {
  const players = averages.filter((player) => player.team === team);
  const most = Math.max(0, ...players.map((player) => player.games));
  return players
    .filter((player) => player.games >= most / 2)
    .sort((first, second) => second.points - first.points)
    .slice(0, LEADERS_PER_TEAM);
}

/**
 * Each team's leading scorers, from every player's averages.
 * @param {PlayerAverages[]} averages
 */
export const listLeaders = (averages) =>
  Object.keys(TEAMS).flatMap((team) => listTeamLeaders(averages, team));
