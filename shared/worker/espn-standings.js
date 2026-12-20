// ESPN's standings tables, read into a league's standings: one row for each team, placed in its
// conference and, for a league that seeds its playoffs league-wide, in the league.
import { EspnStandingsRow, validateSportsData } from "./sports-schema.js";

const ESPN_STANDINGS = "https://site.api.espn.com/apis/v2/sports";

// The league-wide table lists every team together; the default one splits a league into its
// conferences.
/** @param {string} sport @param {number} season @param {{ isLeagueWide?: boolean }} [options] */
export const nameEspnStandingsRequest = (sport, season, { isLeagueWide = false } = {}) =>
  `${ESPN_STANDINGS}/${sport}/standings?season=${season}${isLeagueWide ? "&level=1" : ""}`;

// ESPN's standings give each number as text too, with "-" where a team has none.
/** @param {unknown} text */
function readStandingsNumber(text) {
  if (typeof text !== "string" || text.trim() === "" || text === "-") return null;
  const value = Number(text);
  return Number.isFinite(value) ? value : null;
}

// ESPN writes a leader's games back as "-".
/** @param {unknown} text */
const readGamesBack = (text) => (text === "-" ? 0 : readStandingsNumber(text));

// ESPN writes "-" where a team has nothing, like a clinch it hasn't made.
/** @param {unknown} text */
function readStandingsText(text) {
  const value = typeof text === "string" ? text.trim() : "";
  return value && value !== "-" ? value : null;
}

// ESPN writes a streak as "W5", and the standings show it as "W 5".
/** @param {unknown} text */
const readStreak = (text) => readStandingsText(text)?.replace(/^([WL])(\d+)$/, "$1 $2") ?? null;

/** @type {[field: string, stat: string, read: (text: unknown) => unknown][]} */
const STANDINGS_FIELDS = [
  ["seed", "playoffSeed", readStandingsNumber],
  ["wins", "wins", readStandingsNumber],
  ["losses", "losses", readStandingsNumber],
  ["gamesBack", "gamesBehind", readGamesBack],
  ["clincher", "clincher", readStandingsText],
  ["streak", "streak", readStreak],
  ["lastTen", "Last Ten Games", readStandingsText],
  ["pointsFor", "avgPointsFor", readStandingsNumber],
  ["pointsAgainst", "avgPointsAgainst", readStandingsNumber],
  ["pointDifferential", "pointDifferential", readStandingsNumber],
  ["home", "Home", readStandingsText],
  ["road", "Road", readStandingsText],
];

const STANDINGS_STATS = new Set(STANDINGS_FIELDS.map(([, stat]) => stat));

/** @param {any} entry @param {string | null} group @param {(id: string) => string | null} findTeam */
function readStandingsEntry(entry, group, findTeam) {
  const stats = new Map(
    (entry.stats ?? []).map((/** @type {any} */ stat) => [stat.name, stat.displayValue]),
  );
  return validateSportsData(EspnStandingsRow, {
    team: findTeam(String(entry.team?.id)),
    group,
    ...Object.fromEntries(
      STANDINGS_FIELDS.map(([field, stat, read]) => [field, read(stats.get(stat))]),
    ),
  });
}

/** @param {any} entry */
const trimStandingsEntry = (entry) => ({
  team: { id: entry.team?.id },
  stats: (entry.stats ?? [])
    .filter((/** @type {any} */ stat) => STANDINGS_STATS.has(stat.name))
    .map(({ name, displayValue }) => ({ name, displayValue })),
});

// ESPN can answer for a season not yet begun with the last one's table, which names its own season.
/** @param {any} table */
const trimStandingsTable = (table) => ({
  ...(table?.season !== undefined && { season: table.season }),
  entries: (table?.entries ?? []).map(trimStandingsEntry),
});

/**
 * ESPN's standings with only what `readEspnStandings` reads and the season each table is of, for
 * keeping.
 * @param {any} answer
 */
export function trimEspnStandings(answer) {
  if (answer?.standings) return { standings: trimStandingsTable(answer.standings) };
  return {
    children: (answer?.children ?? []).map((/** @type {any} */ child) => ({
      name: child.name,
      standings: trimStandingsTable(child.standings),
    })),
  };
}

/** @param {any} answer */
const listStandingsGroups = (answer) =>
  answer?.standings
    ? [{ name: null, entries: answer.standings.entries ?? [] }]
    : (answer?.children ?? []).map((/** @type {any} */ child) => ({
        name: child.name ?? null,
        entries: child.standings?.entries ?? [],
      }));

/**
 * ESPN's standings as one row for each team, each under the group ESPN lists it in, or none in a
 * league-wide table, counting each row it couldn't read.
 * @param {any} answer
 * @param {(id: string) => string | null} findTeam
 */
export function readEspnStandings(answer, findTeam) {
  const rows = [];
  let rejected = 0;
  for (const group of listStandingsGroups(answer)) {
    for (const entry of group.entries) {
      try {
        rows.push(readStandingsEntry(entry, group.name, findTeam));
      } catch {
        rejected += 1;
      }
    }
  }
  return { rows, rejected };
}

const CONFERENCES = { "Eastern Conference": "East", "Western Conference": "West" };

/**
 * How many games the standings' teams have played between them, which only grows through a season.
 * @param {any[] | null | undefined} standings
 */
export const countGamesPlayed = (standings) =>
  (standings ?? []).reduce((total, row) => total + row.wins + row.losses, 0);

// A league's margin is a team's points over its opponents' across its games, a game at a time, to
// a tenth, half away from zero; ESPN's rounded averages can miss it by a tenth.
/** @param {any} row */
function readMargin(row) {
  const games = row.wins + row.losses;
  if (row.pointDifferential === null || games === 0) return null;
  const tenths = Math.round(Math.abs(row.pointDifferential / games) * 10);
  return (Math.sign(row.pointDifferential) * tenths) / 10;
}

/**
 * @param {any} row the team's row in the table that places the league's teams
 * @param {any} conferenceRow the team's row in its conference's table
 * @param {(clincher: string | null) => string | null} readClinch
 */
const readStandingsRow = (row, conferenceRow, readClinch) => ({
  team: row.team,
  conference: CONFERENCES[/** @type {keyof typeof CONFERENCES} */ (conferenceRow.group)],
  wins: row.wins,
  losses: row.losses,
  conferencePlace: conferenceRow.seed,
  conferenceGamesBack: conferenceRow.gamesBack,
  clinch: readClinch(row.clincher),
  streak: row.streak,
  lastTen: row.lastTen,
  pointsFor: row.pointsFor,
  pointsAgainst: row.pointsAgainst,
  margin: readMargin(row),
  home: row.home,
  road: row.road,
});

/** @param {any[]} rows @param {Set<string>} teams */
const listsEachTeamOnce = (rows, teams) =>
  rows.length === teams.size &&
  new Set(rows.map((row) => row.team)).size === teams.size &&
  rows.every((row) => teams.has(row.team) && row.seed !== null);

// A table missing a team would drop that team's row from the standings the store saves, so ESPN's
// count only when each table lists every team once, each with its place and in a conference: every
// team the league names, and every team the saved standings hold.
/**
 * @param {any[]} conferenceRows
 * @param {any[] | undefined} leagueRows
 * @param {string[]} expectedTeams
 */
function isWholeTable(conferenceRows, leagueRows, expectedTeams) {
  const teams = new Set(conferenceRows.map((row) => row.team));
  const tables = leagueRows ? [conferenceRows, leagueRows] : [conferenceRows];
  return (
    teams.size > 0 &&
    conferenceRows.every((row) => Object.hasOwn(CONFERENCES, row.group)) &&
    tables.every((rows) => listsEachTeamOnce(rows, teams)) &&
    expectedTeams.every((team) => teams.has(team))
  );
}

/**
 * @param {any[]} conferenceRows
 * @param {any[]} leagueRows
 * @param {(clincher: string | null) => string | null} readClinch
 */
function placeLeagueWide(conferenceRows, leagueRows, readClinch) {
  const conferenceRowByTeam = new Map(conferenceRows.map((row) => [row.team, row]));
  return leagueRows
    .map((row) => ({
      ...readStandingsRow(row, conferenceRowByTeam.get(row.team), readClinch),
      place: row.seed,
      gamesBack: row.gamesBack,
    }))
    .sort((first, second) => first.place - second.place);
}

/** @param {any} first @param {any} second */
const compareConferencePlaces = (first, second) =>
  first.conference.localeCompare(second.conference) ||
  first.conferencePlace - second.conferencePlace;

/**
 * The standings as the league's, from ESPN's conference table and, for a league that seeds its
 * playoffs league-wide, its league-wide one, when they count more games played than the saved
 * ones, and otherwise null.
 * @param {{ conferences: any, league?: any } | null} answers
 * @param {any[] | undefined} savedStandings
 * @param {object} league
 * @param {(id: string) => string | null} league.findTeam
 * @param {string[]} [league.teams] the league's teams this season, for each table to list
 * @param {(clincher: string | null) => string | null} [league.readClinch] the league's letter for
 *   how a team clinched or was eliminated, ESPN's unless the league writes its own
 */
export function readEspnStandingsTables(
  answers,
  savedStandings,
  { findTeam, teams = [], readClinch = (clincher) => clincher },
) {
  if (!answers) return { standings: null, rejected: 0 };
  const conferences = readEspnStandings(answers.conferences, findTeam);
  const league = answers.league ? readEspnStandings(answers.league, findTeam) : null;
  const rejected = conferences.rejected + (league?.rejected ?? 0);
  const expectedTeams = [...teams, ...(savedStandings ?? []).map((row) => row.team)];
  if (!isWholeTable(conferences.rows, league?.rows, expectedTeams))
    return { standings: null, rejected };
  const standings = league
    ? placeLeagueWide(conferences.rows, league.rows, readClinch)
    : conferences.rows
        .map((row) => readStandingsRow(row, row, readClinch))
        .sort(compareConferencePlaces);
  const isNewer = countGamesPlayed(standings) > countGamesPlayed(savedStandings);
  return { standings: isNewer ? standings : null, rejected };
}
