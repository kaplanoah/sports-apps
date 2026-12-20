import { readFileSync } from "node:fs";
import { createEspnMonth, createFakeEspn as createLeagueEspn } from "../../../tests/espn-fake.js";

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
 * ESPN's scoreboard of a month with one game between two teams of the season.
 * @param {string} id
 * @param {string} start
 * @param {{ score?: [string, string] }} [options] the home team's and the away team's points
 */
export const createMonth = (id, start, options) =>
  createEspnMonth(MILWAUKEE_AT_HOME, id, start, options);
