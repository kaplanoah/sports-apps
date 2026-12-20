import { TEAMS } from "../../../page/js/teams.js";
import { hasBothTeams } from "#shared/nearest-games.js";

/** @param {any} side */
const describeMeetingSide = ({ team, score }) => ({ team, score });

/**
 * What a preview serves of a meeting.
 * @param {any} game
 * @returns {{ start: string, away: { team: string, score: number }, home: { team: string, score: number } }}
 */
const describeMeeting = ({ start, away, home }) => ({
  start,
  away: describeMeetingSide(away),
  home: describeMeetingSide(home),
});

/**
 * Whether a game is a final of the regular season, Commissioner's Cup games among them. The game
 * sheet's header already counts a playoff series, and the All-Star Game and the Cup's final aren't
 * meetings that count.
 * @param {any} game
 */
const isCountedFinal = (game) =>
  game.state === "final" && game.round == null && !game.isCupFinal && !game.allStar;

/** @param {any} game @param {string[]} teams two teams, sorted */
const isBetween = (game, teams) =>
  hasBothTeams(game) && [game.away.team, game.home.team].sort().join() === teams.join();

/**
 * Two teams' meetings among a season's games.
 * @param {any[]} seasonGames
 * @param {string[]} teams
 */
function listMeetings(seasonGames, teams) {
  const sorted = [...teams].sort();
  return seasonGames
    .filter((game) => isCountedFinal(game) && isBetween(game, sorted))
    .map(describeMeeting);
}

/**
 * @param {any[]} seasonGames the season's games
 * @param {{ season: number, away: string, home: string }} game
 */
export const describePreview = (seasonGames, { season, away, home }) => ({
  season,
  away,
  home,
  meetings: listMeetings(seasonGames, [away, home]),
});

/**
 * A kept pair's meetings as a preview serves them, without whatever else a meeting was kept with.
 * @param {{ meetings: any[] }} kept
 */
export const listKeptMeetings = (kept) => kept.meetings.map(describeMeeting);

/**
 * Where the store keeps a season's meetings of two teams, whichever is home.
 * @param {number} season
 * @param {string[]} teams
 */
export const nameMeetingsKey = (season, teams) =>
  `meetings/${season}-${[...teams].sort().join("-")}`;

/**
 * The meetings of the two teams of each game in the snapshot that hasn't started, a playoff game or
 * a team's next, once for each pair, or none while the store keeps none of the season's games.
 * @param {any[]} seasonGames the season's games
 * @param {{ season: number, games: any[], nearestGames?: any[] }} snapshot
 */
export function listUpcomingMeetings(seasonGames, { season, games, nearestGames = [] }) {
  if (seasonGames.length === 0) return [];
  const pairs = [...games, ...nearestGames]
    .filter((game) => game.state === "pre" && hasBothTeams(game))
    .map((game) => [game.away.team, game.home.team].sort());
  const uniquePairs = [...new Map(pairs.map((teams) => [teams.join(), teams])).values()];
  return uniquePairs.map((teams) => ({
    season,
    teams,
    meetings: listMeetings(seasonGames, teams),
  }));
}

/** @param {URLSearchParams} searchParams */
export function readTeams(searchParams) {
  const teams = ["away", "home"].map((place) => searchParams.get(place) ?? "");
  const isValid = teams.every((team) => Object.hasOwn(TEAMS, team)) && teams[0] !== teams[1];
  return isValid ? teams : null;
}
