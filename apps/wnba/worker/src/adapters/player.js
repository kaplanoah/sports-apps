import {
  BasketballPlayerNumbers,
  BasketballPlayerTotals,
  BasketballRanks,
  validateSportsData,
} from "../../../../../shared/worker/sports-schema.js";
import { isRecordId } from "../../../../../shared/page/store-path.js";
import { isFinalBoxScore } from "./box-score.js";
import { isRegularSeasonFinal } from "./preview.js";
import { readLeagueDate } from "../../../page/js/days.js";
import { findTeamCodeByEspnId } from "../../../page/js/teams.js";

import { averageTotals, readPerGame, readShare } from "../season-averages.js";

// The WNBA ranks a player among its leaders once she has played 31 of the season's 44 games or
// reached a season's total in that stat, and in a percentage once she has made enough shots. Part
// way through a season, each is that share of it.
export const FULL_SEASON_GAMES = 44;
const LEADER_GAMES = 31;

/**
 * @typedef {Partial<Omit<NonNullable<import("../../../../../shared/worker/sports-schema.js").PlayerNumbersRecord["totals"]>, "PLAYER_NAME">>} NumericTotals
 */

/**
 * @typedef {object} RankedStat
 * @property {string} key what the page calls it
 * @property {(row: NumericTotals) => number | null} read her number, from her totals
 * @property {(row: NumericTotals) => number} [count] what the rule counts, from her
 *   totals, for a stat a season's total ranks her in short of the games
 * @property {number} [needed] how many of it the rule asks for over a whole season
 * @property {boolean} [isShare] whether the rule counts only what she counts, not her games
 * @property {boolean} [isFewestFirst] whether the fewest ranks first, as turnovers do
 */

/** @type {RankedStat[]} */
const RANKED_STATS = [
  { key: "points", read: readPerGame("PTS"), count: (row) => row.PTS, needed: 525 },
  { key: "rebounds", read: readPerGame("REB"), count: (row) => row.REB, needed: 260 },
  { key: "assists", read: readPerGame("AST"), count: (row) => row.AST, needed: 150 },
  { key: "steals", read: readPerGame("STL"), count: (row) => row.STL, needed: 55 },
  { key: "blocks", read: readPerGame("BLK"), count: (row) => row.BLK, needed: 40 },
  { key: "turnovers", read: readPerGame("TOV"), isFewestFirst: true },
  {
    key: "fieldGoalShare",
    read: readShare("FGM", "FGA"),
    count: (row) => row.FGM,
    needed: 110,
    isShare: true,
  },
  {
    key: "threeShare",
    read: readShare("FG3M", "FG3A"),
    count: (row) => row.FG3M,
    needed: 30,
    isShare: true,
  },
  {
    key: "freeThrowShare",
    read: readShare("FTM", "FTA"),
    count: (row) => row.FTM,
    needed: 55,
    isShare: true,
  },
];

// Two numbers this close are the same, however the division rounds.
const SAME_NUMBER = 1e-9;

/**
 * Where the store keeps a player's numbers for a season.
 * @param {number} season
 * @param {string} id
 */
export const nameNumbersKey = (season, id) => `players/${season}-${id}`;

/**
 * Where the store keeps a season's ranked numbers, which it writes once the season's players and
 * rosters are saved.
 * @param {number} season
 */
export const nameRanksKey = (season) => `ranks/${season}`;

/** @typedef {import("./espn-roster.js").EspnPlayerStats["players"][number]} StatsPlayer */
/** @typedef {import("../../../page/js/games-view.js").Game} Game */

/**
 * A player's regular-season totals as the store keeps them, from her season in ESPN's statistics.
 * @param {StatsPlayer} player
 */
export const describeTotals = (player) =>
  validateSportsData(BasketballPlayerTotals, {
    PLAYER_NAME: player.displayName,
    GP: player.games,
    MIN: player.minutes,
    PTS: player.points,
    REB: player.rebounds,
    AST: player.assists,
    STL: player.steals,
    BLK: player.blocks,
    TOV: player.turnovers,
    FGM: player.fieldGoals[0],
    FGA: player.fieldGoals[1],
    FG3M: player.threePointers[0],
    FG3A: player.threePointers[1],
    FTM: player.freeThrows[0],
    FTA: player.freeThrows[1],
  });

/**
 * The code of the team ESPN's statistics list a player on, or null where ESPN names no team of the
 * league.
 * @param {StatsPlayer} player
 */
export const readStatsTeam = (player) =>
  (player.team === null ? null : findTeamCodeByEspnId(player.team)) ?? null;

/**
 * Each player ESPN's whole-league statistics list, under the store's id for her, with her team's
 * code, or null where ESPN names no team of the league, and her season's totals.
 * @param {StatsPlayer[]} players
 * @param {(espnId: string) => string} readId the store's id for a player by ESPN's id for her
 */
export const listSeasonTotals = (players, readId) =>
  players.map((player) => ({
    id: readId(player.id),
    team: readStatsTeam(player),
    firstName: player.firstName,
    lastName: player.lastName,
    totals: describeTotals(player),
  }));

/**
 * Whether a game counts toward a player's season: a final of the regular season or the playoffs,
 * on a known day. The All-Star Game and the Commissioner's Cup final count toward neither.
 * @param {Game} game
 */
const isLoggedFinal = (game) =>
  game.state === "final" && !game.allStar && !game.isCupFinal && readLeagueDate(game.start) != null;

/** @param {Game} game */
const isPlayoffGame = (game) => game.round != null;

/**
 * The most regular-season games any team has finished, which the rule's share of a season counts
 * from.
 * @param {Game[]} games every game the store keeps for the season
 */
export function countSeasonGames(games) {
  /** @type {Map<string, number>} */
  const counts = new Map();
  for (const game of games.filter(isRegularSeasonFinal))
    for (const team of [game.away.team, game.home.team])
      if (team) counts.set(team, (counts.get(team) ?? 0) + 1);
  return Math.max(0, ...counts.values());
}

/**
 * What the rule asks for this far into a season.
 * @param {number} seasonGames
 * @param {number} needed over a whole season
 */
const prorate = (seasonGames, needed) => Math.ceil((needed * seasonGames) / FULL_SEASON_GAMES);

/**
 * Whether a player's totals reach the season's total that ranks her in a stat short of the games.
 * @param {NumericTotals} row
 * @param {RankedStat} stat
 * @param {number} seasonGames
 */
const hasCount = (row, stat, seasonGames) =>
  stat.count != null && stat.needed != null && stat.count(row) >= prorate(seasonGames, stat.needed);

/**
 * Whether a player's totals meet the rule for a stat.
 * @param {NumericTotals} row
 * @param {RankedStat} stat
 * @param {number} seasonGames
 */
function meetsRule(row, stat, seasonGames) {
  if (stat.isShare) return hasCount(row, stat, seasonGames);
  return hasCount(row, stat, seasonGames) || row.GP >= prorate(seasonGames, LEADER_GAMES);
}

/**
 * How far into the season it is, and each ranked stat's numbers among the players who meet the
 * rule for it, from the lowest.
 * @typedef {import("../../../../../shared/worker/sports-schema.js").BasketballRanksRecord} Ranks
 */

/**
 * @param {NumericTotals[]} everyone every player's totals in the regular season
 * @param {number} seasonGames
 * @returns {Ranks}
 */
export function describeRanks(everyone, seasonGames) {
  /** @param {RankedStat} stat */
  const listValues = (stat) =>
    everyone
      .filter((row) => meetsRule(row, stat, seasonGames))
      .map(stat.read)
      .filter((value) => value != null)
      .sort((first, second) => first - second);
  return validateSportsData(BasketballRanks, {
    seasonGames,
    values: /** @type {Ranks["values"]} */ (
      Object.fromEntries(RANKED_STATS.map((stat) => [stat.key, listValues(stat)]))
    ),
  });
}

// The page draws the spread a few dozen points wide, so four places are plenty.
/** @param {number} value */
const roundForCurve = (value) => Math.round(value * 10000) / 10000;

/**
 * How many ranked numbers beat hers: the higher ones, or the lower for a stat the fewest leads.
 * @param {number[]} values
 * @param {number} value
 * @param {RankedStat} stat
 */
const countAhead = (values, value, stat) =>
  stat.isFewestFirst
    ? values.filter((each) => each < value - SAME_NUMBER).length
    : values.filter((each) => each > value + SAME_NUMBER).length;

/**
 * How far she is toward the rule for a stat, as a share of what it asks this far into the season,
 * to two places: of the games or the season's total, whichever she's nearer, or for a percentage
 * of the shots made.
 * @param {NumericTotals} her
 * @param {RankedStat} stat
 * @param {number} seasonGames
 */
function measureProgress(her, stat, seasonGames) {
  const countShare =
    stat.count != null && stat.needed != null
      ? stat.count(her) / prorate(seasonGames, stat.needed)
      : 0;
  const gamesShare = stat.isShare ? 0 : her.GP / prorate(seasonGames, LEADER_GAMES);
  return Math.floor(Math.max(countShare, gamesShare) * 100) / 100;
}

/**
 * Her number in a stat, and, among the players who meet the rule, her place and every number, from
 * the lowest, for the page to draw how they spread, with how far she is toward the rule.
 * @param {NumericTotals} her
 * @param {Ranks} ranks
 * @param {RankedStat} stat
 */
function rankStat(her, ranks, stat) {
  const value = stat.read(her);
  const values = ranks.values[stat.key] ?? [];
  const isRanked = value != null && meetsRule(her, stat, ranks.seasonGames);
  const rank = isRanked ? 1 + countAhead(values, value, stat) : null;
  return {
    key: stat.key,
    value,
    rank,
    count: values.length,
    values: values.map(roundForCurve),
    progress: measureProgress(her, stat, ranks.seasonGames),
  };
}

/**
 * Whether her totals have a stat: a per-game stat is missing only from totals saved before the
 * store kept its column, while a percentage she took no shots for is kept, shown with no number.
 * @param {NumericTotals} her
 * @param {RankedStat} stat
 */
const hasStat = (her, stat) => !!stat.isShare || stat.read(her) != null;

/**
 * Her regular season: her games, her averages, and her place in each ranked stat, or null before
 * she has played.
 * @param {NumericTotals | null} her her totals in the regular season
 * @param {Ranks} ranks
 */
export function describeRegularSeason(her, ranks) {
  if (!her || !(her.GP > 0)) return null;
  return {
    games: her.GP,
    gamesNeeded: prorate(ranks.seasonGames, LEADER_GAMES),
    averages: averageTotals(her),
    stats: RANKED_STATS.filter((stat) => hasStat(her, stat)).map((stat) =>
      rankStat(her, ranks, stat),
    ),
  };
}

/** @typedef {import("../../../../../shared/worker/sports-schema.js").PlayerNumbersRecord} PlayerNumbers */
/** @typedef {NonNullable<PlayerNumbers["lastGame"]>} PlayerGame */
/** @typedef {{ firstName: string, lastName: string }} PlayerName */

/**
 * A player's games in a season, each in order of its start, from the box scores the store keeps.
 * @typedef {object} PlayerLog
 * @property {PlayerName} name as the box scores write it
 * @property {PlayerGame[]} regularGames
 * @property {PlayerGame[]} playoffGames
 */

/**
 * Her shooting, steals, blocks, and turnovers in a box score's line, or none where it counts none.
 * @param {import("../../../../../shared/worker/sports-schema.js").BasketballBoxScoreRecord["home"]["players"][number]} player
 */
function describeLineExtras({ stats }) {
  if (!stats) return {};
  const { fieldGoals, threePointers, freeThrows, steals, blocks, turnovers } = stats;
  return {
    steals,
    blocks,
    turnovers,
    fieldGoalsMade: fieldGoals[0],
    fieldGoalsAttempted: fieldGoals[1],
    threesMade: threePointers[0],
    threesAttempted: threePointers[1],
    freeThrowsMade: freeThrows[0],
    freeThrowsAttempted: freeThrows[1],
  };
}

/**
 * Each player who played in a final, by the store's id for her, with her line in it.
 * @param {Game} game
 * @param {import("../../../../../shared/worker/sports-schema.js").BasketballBoxScoreRecord} boxScore
 */
function listPlayerLines(game, boxScore) {
  const sides = [
    [boxScore.away, boxScore.home],
    [boxScore.home, boxScore.away],
  ];
  return sides.flatMap(([side, other]) =>
    side.players
      .filter((player) => player.id)
      .map((player) => ({
        id: /** @type {string} */ (player.id),
        name: { firstName: player.firstName, lastName: player.lastName },
        line: /** @type {PlayerGame} */ ({
          gameId: game.id,
          day: readLeagueDate(game.start),
          isPlayoffs: isPlayoffGame(game),
          isWin: side.score > other.score,
          teamScore: side.score,
          opponentScore: other.score,
          points: player.points,
          rebounds: player.rebounds,
          assists: player.assists,
          minutes: player.minutes,
          ...describeLineExtras(player),
        }),
      })),
  );
}

/**
 * Every player's games in a season, from the final box score the store keeps for each counted
 * final, and whether it keeps one for every such final.
 * @param {Game[]} games every game the store keeps for the season, in order of its start
 * @param {Map<string, any>} boxScores each final's stored box score, by the store's id for it
 * @returns {{ isWhole: boolean, logs: Map<string, PlayerLog> }}
 */
export function describeGameLogs(games, boxScores) {
  /** @type {Map<string, PlayerLog>} */
  const logs = new Map();
  let isWhole = true;
  for (const game of games.filter(isLoggedFinal)) {
    const boxScore = boxScores.get(game.id);
    if (!isFinalBoxScore(boxScore)) {
      isWhole = false;
      continue;
    }
    for (const { id, name, line } of listPlayerLines(game, boxScore)) {
      const log = logs.get(id) ?? { name, regularGames: [], playoffGames: [] };
      (line.isPlayoffs ? log.playoffGames : log.regularGames).push(line);
      logs.set(id, log);
    }
  }
  return { isWhole, logs };
}

/**
 * A player's numbers in a season, as the store keeps them: her name, as the statistics write it or
 * else her box scores, her regular season's totals, her last game, and her points in each playoff
 * game. Her last game is her latest in the playoffs once she has played in them.
 * @param {object} read
 * @param {PlayerName | null} read.name as the statistics write it
 * @param {PlayerNumbers["totals"]} read.totals
 * @param {PlayerLog | null} read.log
 * @returns {PlayerNumbers}
 */
export function describePlayerNumbers({ name, totals, log }) {
  const playoffGames = log?.playoffGames ?? [];
  const games = playoffGames.length > 0 ? playoffGames : (log?.regularGames ?? []);
  return validateSportsData(BasketballPlayerNumbers, {
    name: name ?? log?.name ?? null,
    totals,
    lastGame: games.at(-1) ?? null,
    playoffPoints: Object.fromEntries(playoffGames.map((game) => [game.gameId, game.points])),
  });
}

/**
 * What her sheet shows, from her numbers, her team's roster, and the season's ranked numbers, or
 * null when neither her roster nor her numbers have her.
 * @param {object} saved
 * @param {string} saved.id
 * @param {string} saved.team
 * @param {number} saved.season
 * @param {PlayerNumbers | null} saved.numbers
 * @param {{ players: any[] } | null} saved.roster
 * @param {Ranks} saved.ranks
 */
export function composePlayer({ id, team, season, numbers, roster, ranks }) {
  const facts = roster?.players.find((player) => player.id === id) ?? null;
  const names = facts ? { firstName: facts.firstName, lastName: facts.lastName } : numbers?.name;
  if (!names) return null;
  return {
    id,
    team,
    season,
    ...names,
    facts,
    lastGame: numbers?.lastGame ?? null,
    playoffPoints: numbers?.playoffPoints ?? {},
    regularSeason: describeRegularSeason(numbers?.totals ?? null, ranks),
  };
}

/** @param {URLSearchParams} searchParams */
export function readId(searchParams) {
  const id = searchParams.get("id");
  return isRecordId("player", id) ? id : null;
}
