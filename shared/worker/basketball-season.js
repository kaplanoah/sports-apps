// What a basketball season's games give its record and schedule, and how long its next update
// waits. Each league hands it its teams and its playoff and game rules.
import { findTeamNearestGames, isPutOff, isToBePlayed, mapById } from "../page/nearest-games.js";
import { isStillIfNecessary } from "../page/series-text.js";
import * as PollSchedule from "../page/poll-schedule.js";

/**
 * @typedef {object} BasketballLeague
 * @property {string[]} teams each team's code
 * @property {(round: number) => number} countWinsNeeded the wins that take a series in a round
 */

// Games that start together keep one order wherever the season lists them.
/** @param {any} first @param {any} second */
export const compareStarts = (first, second) =>
  Date.parse(first.start) - Date.parse(second.start) || first.id.localeCompare(second.id);

/** @param {any[]} games */
export const sortByStart = (games) => games.sort(compareStarts);

/** @param {{ round: number | null }} game */
export const isPlayoffGame = (game) => game.round !== null;

// A team not known yet goes after the one that is, as in a bracket.
/** @param {{ team: string | null, seed: number | null }} side */
const readSeedOrder = (side) => (side.team ? (side.seed ?? 0) : Infinity);

/**
 * Each series of the playoff games, its better seed on top, with the wins its finished games count.
 * @param {any[]} games the season's playoff games
 * @param {BasketballLeague["countWinsNeeded"]} countWinsNeeded
 */
export function countSeriesFromGames(games, countWinsNeeded) {
  /** @type {Record<string, any>} */
  const series = {};
  for (const game of games) {
    if (!game.series) continue;
    const [top, bottom] = [game.home, game.away].sort(
      (first, second) => readSeedOrder(first) - readSeedOrder(second),
    );
    series[game.series] ??= {
      id: game.series,
      round: game.round,
      top: top.team ? { team: top.team, seed: top.seed, wins: 0 } : null,
      bottom: bottom.team ? { team: bottom.team, seed: bottom.seed, wins: 0 } : null,
      winner: null,
      status: "",
      nextGame: null,
    };
    const record = series[game.series];
    if (game.state !== "final" || !record.top || !record.bottom) continue;
    const winner = game.home.score > game.away.score ? game.home.team : game.away.team;
    const side = winner === record.top.team ? record.top : record.bottom;
    side.wins += 1;
    if (side.wins >= countWinsNeeded(game.round)) record.winner = side.team;
  }
  return Object.values(series);
}

/**
 * The series' first game not yet finished.
 * @param {string} seriesId
 * @param {any[]} games
 */
export function findNextGame(seriesId, games) {
  const [next] = games
    .filter((game) => game.series === seriesId && game.state !== "final")
    .sort((first, second) => first.number - second.number);
  return next ? { id: next.id, start: next.start } : null;
}

// The Games view lists every game of the season, which the store saves on its own, again only as a
// game ends or the schedule changes. A game under way is listed as it was before it started, since
// the season's record carries it while it's played, as each team's game now, and only a final
// keeps its score and status, since a row shows a game's start until then.
/**
 * @param {Pick<import("./sports-schema.js").BasketballGameRecord["away"], "team" | "seed" | "score">} side
 * @param {boolean} isFinal
 */
const readScheduledSide = ({ team, seed, score }, isFinal) => ({
  team,
  seed,
  score: isFinal ? score : null,
  isInBonus: false,
});

/** @param {any} game */
function readScheduledGame(game) {
  const isFinal = game.state === "final";
  return {
    id: game.id,
    season: game.season,
    isCupFinal: game.isCupFinal,
    round: game.round,
    series: game.series,
    number: game.number,
    start: game.start,
    state: isFinal ? "final" : "pre",
    status: isFinal ? game.status : "",
    isTimeSet: game.isTimeSet,
    period: null,
    clock: null,
    isIfNeeded: game.isIfNeeded,
    away: readScheduledSide(game.away, isFinal),
    home: readScheduledSide(game.home, isFinal),
    ...(game.allStar && { allStar: game.allStar }),
    ...(game.arena && { arena: game.arena }),
    ...(game.isNeutral && { isNeutral: true }),
  };
}

/**
 * Each team's nearest games, each game once, in order of start: its last, the one it's playing,
 * and its next.
 * @param {any[]} games the season's games, in order of start
 * @param {any[]} series
 * @param {string[]} teams
 */
export function listNearestGames(games, series, teams) {
  const seriesById = mapById(series);
  const nearest = new Set(
    teams.flatMap((team) =>
      Object.values(findTeamNearestGames(games, team, seriesById)).filter(Boolean),
    ),
  );
  return games.filter((game) => nearest.has(game));
}

/** @param {any} game */
export const isTimedToCome = (game) => game.state === "pre" && game.isTimeSet;

/**
 * When the league had each of the season's games it put off and hasn't played to start, regular
 * season and playoffs, kept apart since the schedule's copy of a game to come leaves out its status.
 * @param {any[]} games
 * @returns {string[]}
 */
const listPutOffStarts = (games) =>
  games.filter((game) => isTimedToCome(game) && isPutOff(game)).map((game) => game.start);

/**
 * @param {any} game
 * @param {Map<string, any>} seriesById
 * @param {BasketballLeague["countWinsNeeded"]} countWinsNeeded
 */
function isStillIfNeeded(game, seriesById, countWinsNeeded) {
  if (!isPlayoffGame(game)) return false;
  const series = seriesById.get(game.series);
  return isStillIfNecessary({
    state: game.state,
    ifNecessary: game.isIfNeeded,
    number: game.number,
    winsNeeded: countWinsNeeded(game.round),
    wins: [series?.top?.wins ?? 0, series?.bottom?.wins ?? 0],
  });
}

/**
 * What a season's games and series give its record and schedule: its playoff games, each team's
 * nearest games, and every game as the schedule saves it, each marked if needed only while its
 * series may not need it.
 * @param {any[]} listedGames the season's games, in order of start
 * @param {any[]} series
 * @param {BasketballLeague} league
 */
export function describeSeasonParts(listedGames, series, { teams, countWinsNeeded }) {
  const seriesById = mapById(series);
  const seasonGames = listedGames.map((game) => ({
    ...game,
    isIfNeeded: isStillIfNeeded(game, seriesById, countWinsNeeded),
  }));
  return {
    seriesById,
    seasonGames,
    series,
    games: seasonGames.filter(isPlayoffGame),
    nearestGames: listNearestGames(seasonGames, series, teams),
    putOffStarts: listPutOffStarts(seasonGames),
    schedule: seasonGames.map(readScheduledGame),
  };
}

/**
 * @typedef {object} SeasonGameParts the parts of a basketball season's snapshot that name games
 * @property {any[]} games
 * @property {any[]} nearestGames
 * @property {any[]} schedule
 * @property {any[] | null} series
 * @property {string[]} behindGames
 * @property {any[]} followedBehindGames
 */

/**
 * Every game a season's snapshot names, the schedule's first, as each part has it.
 * @param {SeasonGameParts} snapshot
 */
export const listSeasonGames = (snapshot) => [
  ...snapshot.schedule,
  ...snapshot.games,
  ...snapshot.nearestGames,
  ...snapshot.followedBehindGames,
  ...(snapshot.series ?? []).flatMap((series) => (series.nextGame ? [series.nextGame] : [])),
];

/** The facts a basketball league's identity policy keeps of each game. */
export const GAME_FACT_FIELDS = ["season", "isCupFinal", "round"];

/**
 * A game's facts the ledger keeps, each one the game holds, its season the one it's read for
 * unless it names its own.
 * @param {any} game
 * @param {number | null} season
 */
export const readGameFacts = (game, season) =>
  Object.fromEntries(
    GAME_FACT_FIELDS.map((field) => [
      field,
      field === "season" ? (game.season ?? season) : game[field],
    ]).filter(([, value]) => value !== undefined && value !== null),
  );

/**
 * What the ledger keeps of a game the store names. A game may not carry its teams.
 * @param {Pick<import("./identity-documents.js").IdentityPolicy, "readGameFacts">} policy
 * @param {any} game the league's game as built
 * @param {number} season
 */
const describeGameFacts = (policy, game, season) => ({
  ...policy.readGameFacts(game, season),
  away: game.away?.team,
  home: game.home?.team,
  start: game.start,
});

/**
 * The id the store keeps each of a season's games under, by the league's, minted as the ledger
 * first sees a game while the store keeps minted IDs.
 * @param {Pick<import("./identity.js").RecordIds, "nameStoreIds">} lookup
 * @param {Pick<import("./identity-documents.js").IdentityPolicy, "readGameFacts">} policy
 * @param {any[]} games the league's games as built
 * @param {number} season
 * @returns {Promise<Map<string, string>>}
 */
export const nameStoreGameIds = (lookup, policy, games, season) =>
  lookup.nameStoreIds(
    "game",
    games.map((game) => ({ vendorId: game.id, facts: describeGameFacts(policy, game, season) })),
  );

/**
 * The id the store keeps a record of the season under.
 * @param {Map<string, string>} ids the store's id for each record of its type, by the league's
 * @param {"game" | "player"} type
 * @param {string | number} id the league's id for the record
 */
function readStoreId(ids, type, id) {
  const named = ids.get(String(id));
  if (named === undefined) throw new Error(`The store has no id for a ${type} of the season`);
  return named;
}

/**
 * The store's id for each player and game a league's read names, by the league's id.
 * @typedef {{ player: (leagueId: string | number) => string, game: (leagueId: string | number) => string }} StoreIds
 */

/**
 * The ids of a store that names its records by the league's.
 * @type {StoreIds}
 */
export const LEAGUE_STORE_IDS = { player: String, game: String };

/**
 * The store's ids for a read's records, from the ids the ledger named them by.
 * @param {{ player: Map<string, string>, game: Map<string, string> }} named
 * @returns {StoreIds}
 */
export const createStoreIds = (named) => ({
  player: (id) => readStoreId(named.player, "player", id),
  game: (id) => readStoreId(named.game, "game", id),
});

/**
 * A season's snapshot with each game named by the id the store keeps it under, in every part that
 * names one.
 * @template {SeasonGameParts} T
 * @param {T} snapshot
 * @param {Map<string, string>} ids the store's id for each game, by the league's
 * @returns {T}
 */
export function renameSeasonGames(snapshot, ids) {
  const rename = (/** @type {string} */ id) => readStoreId(ids, "game", id);
  const renameGame = (/** @type {any} */ game) => ({ ...game, id: rename(game.id) });
  return {
    ...snapshot,
    games: snapshot.games.map(renameGame),
    nearestGames: snapshot.nearestGames.map(renameGame),
    schedule: snapshot.schedule.map(renameGame),
    series:
      snapshot.series?.map((series) =>
        series.nextGame ? { ...series, nextGame: renameGame(series.nextGame) } : series,
      ) ?? null,
    behindGames: snapshot.behindGames.map(rename),
    followedBehindGames: snapshot.followedBehindGames.map(renameGame),
  };
}

const POLL_LIVE_MS = 15 * 1000;
// The last minutes of the 4th quarter and all of overtime are followed as fast as the Worker's
// copy of the scoreboard turns over.
const POLL_CLOSING_MS = 5 * 1000;
// No longer than the wait between updates in a game's closing stretch, so each one reads the
// league's feeds afresh.
export const SNAPSHOT_REUSE_MS = POLL_CLOSING_MS;
const CLOSING_SECONDS = 5 * 60;

/**
 * The seconds left on a period's clock, which reads like 4:32, or 45.2 under a minute.
 * @param {string} clock
 */
export function readClockSeconds(clock) {
  const [minutes, seconds] = clock.includes(":") ? clock.split(":") : ["0", clock];
  return Number(minutes) * 60 + Number(seconds);
}

/** @param {any} game @param {number} regulationPeriods */
function isClosingStretch(game, regulationPeriods) {
  if (game.state !== "live") return false;
  if (game.period > regulationPeriods) return true;
  return (
    game.period === regulationPeriods &&
    typeof game.clock === "string" &&
    readClockSeconds(game.clock) <= CLOSING_SECONDS
  );
}

/**
 * How long the next update waits, from the games the league follows.
 * @param {object} followed
 * @param {any[]} followed.games the games the league follows, as the latest word has them
 * @param {any[] | undefined} followed.series
 * @param {string[] | undefined} followed.putOffStarts
 * @param {number} followed.regulationPeriods
 * @param {number} followed.now
 */
export function choosePollDelay({ games, series, putOffStarts, regulationPeriods, now }) {
  const seriesById = mapById(series);
  return PollSchedule.choosePollDelay({
    isLive: games.some((game) => game.state === "live"),
    starts: games
      .filter((game) => isTimedToCome(game) && isToBePlayed(game, seriesById))
      .map((game) => Date.parse(game.start)),
    putOffStarts: (putOffStarts ?? []).map(Date.parse),
    liveMs: games.some((game) => isClosingStretch(game, regulationPeriods))
      ? POLL_CLOSING_MS
      : POLL_LIVE_MS,
    now,
  });
}
