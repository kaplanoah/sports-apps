import { readFileSync } from "node:fs";
import { readEspnPlayerStats, readEspnRoster } from "../../../shared/worker/espn-adapter.js";
import { readPlayerName } from "../../../shared/worker/player-name.js";
import { indexRosters } from "../worker/src/player-index.js";
import { describeTotals } from "../worker/src/adapters/player.js";
import { describeAverages, listLeaders } from "../worker/src/season-averages.js";
import { TEAMS, findTeamCodeByEspnId } from "../page/js/teams.js";
import { nameEspnRosterRequest, nameEspnStatsRequest } from "../worker/src/adapters/espn-roster.js";
import { nameInjuriesRequest } from "../worker/src/injuries.js";

/** @param {string} name */
const readFixture = (name) =>
  JSON.parse(readFileSync(`${import.meta.dirname}/fixtures/${name}.json`, "utf8"));

// Every player's regular season in 2025 and 2026 as ESPN's statistics answered in December, after
// the 2026 season.
export const ESPN_TOTALS = readFixture("2026-12-20-espn-totals");
// Every team's roster as ESPN answered it the same day, for the season it holds as current.
export const ESPN_ROSTERS = readFixture("2026-12-20-espn-rosters");
// ESPN's injury report of a day in the 2026 playoffs.
const INJURIES = readFixture("2026-10-11-espn-injuries");
// The rosters the store kept from the league's feeds, under the league's ids: the Liberty's of
// 2025, and every team's of 2026 as the league answered on October 13.
export const KEPT_ROSTERS = readFixture("2026-10-13-kept-rosters");

/** The list of 2026's players the store keeps (`player-index.js`), from every team's roster. */
export const readPlayerIndex = () => indexRosters(2026, Object.values(KEPT_ROSTERS.rosters[2026]));

/**
 * Each 2026 player's id on the rosters the store keeps, by her team and the letters of her name,
 * so a player ESPN names takes the id the store has for her.
 */
function indexKeptIds() {
  /** @type {Map<string, string>} */
  const ids = new Map();
  for (const roster of Object.values(KEPT_ROSTERS.rosters[2026]))
    for (const player of roster.players)
      ids.set(`${roster.team} ${readPlayerName(player)}`, player.id);
  return ids;
}

/** Every player's averages in 2026, and each team's leading scorers, from the season's totals. */
export function readSeasonAverages() {
  const keptIds = indexKeptIds();
  const players = readEspnPlayerStats(ESPN_TOTALS.totals[2026]).players.flatMap((player) => {
    const team = player.team === null ? null : findTeamCodeByEspnId(player.team);
    if (!team) return [];
    const id = keptIds.get(`${team} ${readPlayerName(player)}`) ?? player.id;
    const { firstName, lastName } = player;
    return [{ id, team, firstName, lastName, totals: describeTotals(player) }];
  });
  const averages = describeAverages(players);
  return { averages, leaders: listLeaders(averages) };
}

/**
 * The season as the store keeps it: its record, with the season's leaders, which the store saves
 * beside it.
 * @template {object} T
 * @param {T} season
 */
export const addSeasonLeaders = (season) => ({ ...season, leaders: readSeasonAverages().leaders });

/**
 * Each team's 2026 roster as ESPN answered it, read as the store reads it.
 * @param {string} team
 */
export const readEspnTeamRoster = (team) => readEspnRoster(ESPN_ROSTERS.rosters[`${team}:2026`]);

/** ESPN's answers, by request: every player's totals of 2025 and 2026, each team's 2026 roster, and the injury report. */
export function listPlayerAnswers() {
  /** @type {Record<string, any>} */
  const answers = {};
  for (const [season, answer] of Object.entries(ESPN_TOTALS.totals))
    answers[nameEspnStatsRequest(Number(season), 1)] = answer;
  for (const team of Object.keys(TEAMS))
    answers[nameEspnRosterRequest(team, 2026)] = ESPN_ROSTERS.rosters[`${team}:2026`];
  answers[nameInjuriesRequest()] = INJURIES.report;
  return answers;
}

/**
 * The store's id for each of ESPN's 2026 players the rosters it kept from the league name, by
 * ESPN's id, matched by her team and name on ESPN's rosters and in its totals.
 */
function indexKeptIdsByEspnId() {
  const keptIds = indexKeptIds();
  const listed = [
    ...Object.keys(TEAMS).flatMap((team) =>
      ESPN_ROSTERS.rosters[`${team}:2026`].athletes.map((/** @type {any} */ athlete) => ({
        team,
        athlete,
      })),
    ),
    ...ESPN_TOTALS.totals[2026].athletes.map((/** @type {any} */ { athlete }) => ({
      team: findTeamCodeByEspnId(athlete.teamId),
      athlete,
    })),
  ];
  /** @type {Map<string, string>} */
  const ids = new Map();
  for (const { team, athlete } of listed) {
    const keptId = keptIds.get(`${team} ${readPlayerName(athlete)}`);
    if (keptId) ids.set(athlete.id, keptId);
  }
  return ids;
}

/**
 * ESPN's answers as a store that ties each of ESPN's players to the one the league named reads
 * them: every player the rosters it kept from the league name under her id there, as the box
 * scores it kept from the league do.
 */
export function listPlayerAnswersUnderKeptIds() {
  const ids = indexKeptIdsByEspnId();
  /** @param {any} athlete */
  const renameAthlete = (athlete) => ({ ...athlete, id: ids.get(athlete.id) ?? athlete.id });
  return Object.fromEntries(
    Object.entries(listPlayerAnswers()).map(([request, answer]) => {
      if (answer?.athletes?.[0]?.athlete)
        return [
          request,
          {
            ...answer,
            athletes: answer.athletes.map((/** @type {any} */ row) => ({
              ...row,
              athlete: renameAthlete(row.athlete),
            })),
          },
        ];
      if (Array.isArray(answer?.athletes))
        return [request, { ...answer, athletes: answer.athletes.map(renameAthlete) }];
      return [request, answer];
    }),
  );
}

/**
 * ESPN's game summary as that store reads it: each player in its box score under the id the
 * rosters it kept from the league name her by.
 *
 * @param {any} summary
 */
export function readSummaryUnderKeptIds(summary) {
  const ids = indexKeptIdsByEspnId();
  return {
    ...summary,
    boxscore: {
      ...summary.boxscore,
      players: summary.boxscore.players.map((/** @type {any} */ side) => ({
        ...side,
        statistics: side.statistics.map((/** @type {any} */ table) => ({
          ...table,
          athletes: table.athletes.map((/** @type {any} */ row) => ({
            ...row,
            athlete: { ...row.athlete, id: ids.get(row.athlete.id) ?? row.athlete.id },
          })),
        })),
      })),
    },
  };
}

/**
 * @typedef {object} TestLine
 * @property {string | null} id
 * @property {string} [firstName]
 * @property {string} [lastName]
 * @property {number} [minutes]
 * @property {number} [points]
 */

/**
 * A side of a final's box score as the store keeps it, with only its players' lines filled in.
 * @param {{ team: string, score: number, players?: TestLine[] }} side
 */
const describeBoxScoreSide = ({ team, score, players = [] }) => ({
  team,
  score,
  periods: [],
  stats: {
    fieldGoals: [0, 0],
    threePointers: [0, 0],
    freeThrows: [0, 0],
    rebounds: 0,
    assists: 0,
    turnovers: 0,
    paintPoints: 0,
    benchPoints: 0,
    biggestLead: 0,
  },
  players: players.map((player) => ({
    firstName: "",
    lastName: "",
    minutes: 30,
    points: 0,
    rebounds: 0,
    assists: 0,
    fouls: 0,
    ...player,
  })),
});

/**
 * A final as the store keeps it in the season, and the box score it keeps for it.
 * @param {object} final
 * @param {string} final.id
 * @param {string} final.start
 * @param {{ team: string, score: number, players?: TestLine[] }} final.away
 * @param {{ team: string, score: number, players?: TestLine[] }} final.home
 * @param {number} [final.period] the last period played
 * @param {number | null} [final.round] the playoff round, or null in the regular season
 * @param {boolean} [final.allStar]
 */
export function describeStoredFinal({
  id,
  start,
  away,
  home,
  period = 4,
  round = null,
  allStar = false,
}) {
  /** @type {import("../page/js/games-view.js").Game} */
  const game = {
    id,
    season: new Date(start).getUTCFullYear(),
    isCupFinal: false,
    round,
    series: null,
    number: null,
    start,
    state: "final",
    status: "Final",
    isTimeSet: true,
    period,
    clock: null,
    isIfNeeded: false,
    away: { team: away.team, seed: null, score: away.score, isInBonus: false },
    home: { team: home.team, seed: null, score: home.score, isInBonus: false },
    ...(allStar && { allStar: { away: "Team Clark", home: "Team Collier" } }),
  };
  const boxScore = {
    id,
    state: "final",
    period,
    leadChanges: null,
    timesTied: null,
    away: describeBoxScoreSide(away),
    home: describeBoxScoreSide(home),
  };
  return { game, boxScore };
}
