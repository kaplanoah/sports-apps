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
export const isRegularSeasonFinal = (game) =>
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
    .filter((game) => isRegularSeasonFinal(game) && isBetween(game, sorted))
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

/** @param {URLSearchParams} searchParams */
export function readTeams(searchParams) {
  const teams = ["away", "home"].map((place) => searchParams.get(place) ?? "");
  const isValid = teams.every((team) => Object.hasOwn(TEAMS, team)) && teams[0] !== teams[1];
  return isValid ? teams : null;
}
