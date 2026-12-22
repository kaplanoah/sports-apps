import { readFileSync } from "node:fs";
import {
  createEspnMonth,
  createFakeEspn as createLeagueEspn,
  createSeasonBuilder,
  createStandingsReader,
  rewindEspnMonths,
} from "../../../tests/espn-fake.js";
import { nba } from "../worker/src/espn-season.js";

// ESPN's 2025-26 season, each month from October to June, recorded after the Finals: preseason, the
// NBA Cup, the All-Star break, the play-in, and every playoff round, with the final standings.
export const SEASON = JSON.parse(
  readFileSync(new URL("./fixtures/2026-12-16-espn-season.json", import.meta.url), "utf8"),
);

const MILWAUKEE_AT_HOME = {
  home: "15",
  away: "23",
  venue: { fullName: "Fiserv Forum", address: { city: "Milwaukee", state: "WI" } },
};

/**
 * A stand-in for ESPN's NBA scoreboards and standings, the recorded season's unless given others.
 * @param {object} [options]
 * @param {Record<string, any>} [options.months]
 * @param {any} [options.standings] ESPN's conference standings
 */
export const createFakeEspn = ({
  months = SEASON.months,
  standings = SEASON.standings.conferences,
} = {}) => createLeagueEspn({ months, standings });

/**
 * The recorded season's months as ESPN had them at `now`, each game after it yet to start.
 * @param {number} now
 */
export const rewindSeason = (now) => rewindEspnMonths(SEASON.months, now);

export const readStandings = createStandingsReader(nba, SEASON.months);

export { nameGameId } from "../../../tests/espn-fake.js";

// The recorded season's snapshot, as of after the Finals, and the store's id for each game.
export const { buildSeason, gameIds: GAME_IDS } = createSeasonBuilder(nba, SEASON, {
  season: 2025,
  now: "2026-12-16T12:00Z",
});

/**
 * ESPN's scoreboard of a month with one game between two teams of the season.
 * @param {string} id
 * @param {string} start
 * @param {{ score?: [string, string] }} [options] the home team's and the away team's points
 */
export const createMonth = (id, start, options) =>
  createEspnMonth(MILWAUKEE_AT_HOME, id, start, options);
