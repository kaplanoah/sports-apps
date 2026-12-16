// A team's nearest games, which its sheet shows as cards (game-cards.js), and which of a season's
// games will be played. Runs in both the browser page and the Worker, so it uses no DOM and no
// globals.

/** @typedef {{ id: string, state: string, status?: string, series?: string | null, isIfNeeded?: boolean, away: { team: string | null }, home: { team: string | null } }} SeasonGame */
/** @typedef {{ winner?: string | null }} DecidedSeries */

/**
 * A team's last finished game, the one it's playing, and its next, each null when it has none.
 * Each league says which of the team's games still to come will be played.
 * @template {{ state: string }} Game
 * @param {Game[]} games the team's own, in order of start
 * @param {(game: Game) => boolean} isPlayable
 * @returns {{ last: Game | null, now: Game | null, next: Game | null }}
 */
export const findNearestGames = (games, isPlayable) => ({
  last: games.findLast((game) => game.state === "final") ?? null,
  now: games.find((game) => game.state === "live") ?? null,
  next: games.find((game) => game.state === "pre" && isPlayable(game)) ?? null,
});

/**
 * @param {SeasonGame} game
 * @param {string} team
 */
const isPlaying = (game, team) => game.away.team === team || game.home.team === team;

// The league marks a game it put off or called off in its status, and keeps it as one to come.
/** @param {{ status?: string }} game */
export const isPutOff = (game) => /postpon|ppd|cancel/i.test(game.status ?? "");

// Once a series is decided, the games it no longer needs never happen.
/**
 * @param {SeasonGame} game
 * @param {Map<string, DecidedSeries>} seriesById
 */
export const isCalledOff = (game, seriesById) =>
  game.state === "pre" && !!game.isIfNeeded && !!seriesById.get(game.series ?? "")?.winner;

/**
 * Whether a game will be played: one its series no longer needs, or the league put off, won't.
 * @param {SeasonGame} game
 * @param {Map<string, DecidedSeries>} seriesById
 */
export const isToBePlayed = (game, seriesById) => !isCalledOff(game, seriesById) && !isPutOff(game);

/**
 * @template {{ id: string }} [Item=any]
 * @param {Item[] | null | undefined} records
 * @returns {Map<string, Item>}
 */
export const mapById = (records) => new Map((records ?? []).map((record) => [record.id, record]));

/** @param {{ away?: { team: string | null }, home?: { team: string | null } }} game */
export const hasBothTeams = (game) => !!(game.away?.team && game.home?.team);

/**
 * Whether a game will be played between two known teams.
 * @param {SeasonGame} game
 * @param {Map<string, DecidedSeries>} seriesById
 */
export const isPlayable = (game, seriesById) =>
  hasBothTeams(game) && isToBePlayed(game, seriesById);

/**
 * A team's last finished game, the one it's playing, and its next, each null when it has none. The
 * next is one whose other team is known, and one that will be played.
 * @template {SeasonGame} Game
 * @param {Game[]} games in order of start
 * @param {string} team
 * @param {Map<string, DecidedSeries>} seriesById
 * @returns {{ last: Game | null, now: Game | null, next: Game | null }}
 */
export const findTeamNearestGames = (games, team, seriesById) =>
  findNearestGames(
    games.filter((game) => isPlaying(game, team)),
    (game) => isPlayable(game, seriesById),
  );
