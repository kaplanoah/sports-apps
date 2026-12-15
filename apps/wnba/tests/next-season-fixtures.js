import { readPlayoffGameId } from "../worker/src/adapters/wnba.js";

/**
 * The recorded schedule as the league lists the next season's before it starts: its preseason and
 * regular season a year later, numbered for that season, none of them played, and no playoffs.
 * @param {any} schedule
 */
export function moveScheduleToNextSeason(schedule) {
  const nextSeason = Number(schedule.leagueSchedule.seasonYear) + 1;
  /** @param {any} team */
  const clearScore = (team) => ({ ...team, score: 0 });
  /** @param {any} game */
  const moveGame = (game) => {
    const start = new Date(game.gameDateTimeUTC);
    start.setUTCFullYear(nextSeason);
    return {
      ...game,
      gameId: `${game.gameId.slice(0, 3)}${nextSeason % 100}${game.gameId.slice(5)}`,
      gameStatus: 1,
      gameDateTimeUTC: start.toISOString().replace(".000Z", "Z"),
      awayTeam: clearScore(game.awayTeam),
      homeTeam: clearScore(game.homeTeam),
    };
  };
  const gameDates = schedule.leagueSchedule.gameDates
    .map((/** @type {any} */ day) => ({
      ...day,
      games: day.games
        .filter((/** @type {any} */ game) => !readPlayoffGameId(game.gameId))
        .map(moveGame),
    }))
    .filter((/** @type {any} */ day) => day.games.length);
  return { leagueSchedule: { seasonYear: String(nextSeason), gameDates } };
}
