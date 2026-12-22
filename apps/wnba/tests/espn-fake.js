import { readFileSync } from "node:fs";
import {
  createEspnMonth,
  createFakeEspn as createLeagueEspn,
  createSeasonBuilder,
  createStandingsReader,
  rewindEspnMonths,
} from "../../../tests/espn-fake.js";
import { wnba } from "../worker/src/espn-season.js";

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

/**
 * The recorded season's months as ESPN had them at `now`, each game after it yet to start.
 * @param {number} now
 */
export const rewindSeason = (now) => rewindEspnMonths(SEASON.months, now);

export const readStandings = createStandingsReader(wnba, SEASON.months);

export { nameGameId } from "../../../tests/espn-fake.js";

// The recorded season's snapshot, as of after the Finals.
export const { buildSeason } = createSeasonBuilder(wnba, SEASON, {
  season: 2026,
  now: "2026-12-20T12:00Z",
});

/**
 * ESPN's scoreboard of a month with one game between two teams of the season.
 * @param {string} id
 * @param {string} start
 * @param {{ score?: [string, string] }} [options] the home team's and the away team's points
 */
export const createMonth = (id, start, options) =>
  createEspnMonth(WASHINGTON_AT_HOME, id, start, options);
