import { readFileSync } from "node:fs";
import { formatEspnDay } from "../../../shared/worker/espn-adapter.js";

// ESPN's 2025-26 season, each month from October to June, recorded after the Finals: preseason, the
// NBA Cup, the All-Star break, the play-in, and every playoff round, with the final standings.
export const SEASON = JSON.parse(
  readFileSync(new URL("./fixtures/2026-12-16-espn-season.json", import.meta.url), "utf8"),
);

/**
 * A stand-in for ESPN's NBA scoreboards and standings, answering from `months`, each month's
 * scoreboard by its month like 202510, which lists no games for a month it doesn't have. A day's
 * scoreboard is its own in `days`, by its day like 20260605, or else lists the months' games on
 * that Eastern day. Each request is noted as its kind and date or season, like `month 202510`, and
 * one in `failing`, by that note or by its kind alone, answers 503.
 * @param {object} [options]
 * @param {Record<string, any>} [options.months]
 * @param {any} [options.standings] ESPN's conference standings
 */
export function createFakeEspn({
  months = SEASON.months,
  standings = SEASON.standings.conferences,
} = {}) {
  const espn = {
    months: structuredClone(months),
    standings: structuredClone(standings),
    /** @type {Record<string, any>} */
    days: {},
    /** @type {Set<string>} */
    failing: new Set(),
    /** @type {string[]} */
    requests: [],
    /** @param {string | URL | Request} input */
    fetchImpl: async (input) => {
      const url = new URL(String(input));
      const [kind, key, answer] = readRequest(url);
      const request = `${kind} ${key}`;
      espn.requests.push(request);
      if (espn.failing.has(kind) || espn.failing.has(request))
        return new Response("unavailable", { status: 503 });
      return Response.json(answer);
    },
  };

  /** @param {string} day */
  const listDayEvents = (day) =>
    Object.values(espn.months)
      .flatMap((month) => month.events)
      .filter((event) => formatEspnDay(Date.parse(event.date)) === day);

  /** @param {URL} url @returns {[string, string, any]} */
  function readRequest(url) {
    if (url.pathname.endsWith("/standings")) {
      const season = /** @type {string} */ (url.searchParams.get("season"));
      return ["standings", season, espn.standings];
    }
    const dates = /** @type {string} */ (url.searchParams.get("dates"));
    if (dates.length === 6) return ["month", dates, espn.months[dates] ?? { events: [] }];
    return ["day", dates, espn.days[dates] ?? { events: listDayEvents(dates) }];
  }

  return espn;
}

/**
 * ESPN's scoreboard of a month with one game between two teams of the season, given its id and
 * start, which hasn't started, or, with `score`, is final.
 * @param {string} id
 * @param {string} start
 * @param {{ score?: [string, string] }} [options] the home team's and the away team's points
 */
export function createMonth(id, start, { score } = {}) {
  const status = score
    ? {
        period: 4,
        displayClock: "0.0",
        type: { state: "post", completed: true, shortDetail: "Final" },
      }
    : { period: 0, displayClock: "0.0", type: { state: "pre", completed: false, shortDetail: "" } };
  const sides = [
    { id: "15", homeAway: "home", ...(score && { score: score[0] }) },
    { id: "23", homeAway: "away", ...(score && { score: score[1] }) },
  ];
  const competition = {
    date: start,
    type: { abbreviation: "STD" },
    notes: [],
    timeValid: true,
    neutralSite: false,
    status,
    venue: { fullName: "Fiserv Forum", address: { city: "Milwaukee", state: "WI" } },
    competitors: sides,
    broadcasts: [],
  };
  return { events: [{ id, date: start, season: { type: 2 }, competitions: [competition] }] };
}
