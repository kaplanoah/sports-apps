import { readFileSync } from "node:fs";
import { createEspnMonth, createFakeEspn as createLeagueEspn } from "../../../tests/espn-fake.js";

// ESPN's 2026 season, each month from April to October, recorded after the Finals: preseason, the
// Commissioner's Cup final, the All-Star Game, and every playoff round, with the final standings,
// league-wide and by conference.
export const SEASON = JSON.parse(
  readFileSync(new URL("./fixtures/2026-12-20-espn-season.json", import.meta.url), "utf8"),
);

const WASHINGTON_AT_HOME = {
  home: "16",
  away: "20",
  venue: { fullName: "CareFirst Arena", address: { city: "Washington", state: "DC" } },
};

/**
 * A stand-in for ESPN's WNBA scoreboards and standings, the recorded season's unless given others.
 * @param {object} [options]
 * @param {Record<string, any>} [options.months]
 * @param {{ conferences: any, league: any }} [options.standings]
 */
export const createFakeEspn = ({ months = SEASON.months, standings = SEASON.standings } = {}) =>
  createLeagueEspn({
    months,
    standings: standings.conferences,
    leagueStandings: standings.league,
  });

/** @param {any} event */
function rewindEvent(event) {
  const competition = event.competitions[0];
  competition.status = { period: 0, type: { state: "pre", completed: false, shortDetail: "" } };
  for (const side of competition.competitors) delete side.score;
}

/**
 * The recorded season's months as ESPN had them at `now`, each game after it yet to start.
 * @param {number} now
 * @returns {Record<string, any>}
 */
export function rewindSeason(now) {
  const months = structuredClone(SEASON.months);
  for (const month of Object.values(months))
    for (const event of month.events) if (Date.parse(event.date) > now) rewindEvent(event);
  return months;
}

/**
 * ESPN's scoreboard of a month with one game between two teams of the season.
 * @param {string} id
 * @param {string} start
 * @param {{ score?: [string, string] }} [options] the home team's and the away team's points
 */
export const createMonth = (id, start, options) =>
  createEspnMonth(WASHINGTON_AT_HOME, id, start, options);
