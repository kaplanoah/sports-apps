import { formatEspnDay } from "../shared/worker/espn-adapter.js";

/**
 * A stand-in for a basketball league's ESPN scoreboards and standings, answering from `months`,
 * each month's scoreboard by its month like 202510, which lists no games for a month it doesn't
 * have. A day's scoreboard is its own in `days`, by its day like 20260605, or else lists the months'
 * games on that Eastern day. The standings are the conferences' table, or with `level=1` the
 * league-wide one. A game's summary is its own in `summaries`, by ESPN's id of the game, or else
 * isn't found. Each request is noted as its kind and date, season, or game, like `month 202510`,
 * `league-standings 2026`, or `summary 401918311`, and one in `failing`, by that note or by its kind
 * alone, answers 503.
 * @param {object} options
 * @param {Record<string, any>} options.months
 * @param {any} options.standings ESPN's conference standings
 * @param {any} [options.leagueStandings] ESPN's league-wide standings
 */
export function createFakeEspn({ months, standings, leagueStandings = null }) {
  const espn = {
    months: structuredClone(months),
    standings: structuredClone(standings),
    leagueStandings: structuredClone(leagueStandings),
    /** @type {Record<string, any>} */
    days: {},
    /** @type {Record<string, any>} */
    summaries: {},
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
      if (answer === undefined) return new Response("not found", { status: 404 });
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
    if (url.pathname.endsWith("/summary")) {
      const event = /** @type {string} */ (url.searchParams.get("event"));
      return ["summary", event, espn.summaries[event]];
    }
    if (url.pathname.endsWith("/standings")) {
      const season = /** @type {string} */ (url.searchParams.get("season"));
      if (url.searchParams.get("level") === "1")
        return ["league-standings", season, espn.leagueStandings];
      return ["standings", season, espn.standings];
    }
    const dates = /** @type {string} */ (url.searchParams.get("dates"));
    if (dates.length === 6) return ["month", dates, espn.months[dates] ?? { events: [] }];
    return ["day", dates, espn.days[dates] ?? { events: listDayEvents(dates) }];
  }

  return espn;
}

/**
 * @typedef {object} EspnMatchup two teams of a league's season, by ESPN's ids, and where they meet
 * @property {string} home
 * @property {string} away
 * @property {{ fullName: string, address: { city: string, state: string } }} venue
 */

/**
 * ESPN's scoreboard of a month with one game of the matchup's, given its id and start, which hasn't
 * started, or, with `score`, is final.
 * @param {EspnMatchup} matchup
 * @param {string} id
 * @param {string} start
 * @param {{ score?: [string, string] }} [options] the home team's and the away team's points
 */
export function createEspnMonth({ home, away, venue }, id, start, { score } = {}) {
  const status = score
    ? {
        period: 4,
        displayClock: "0.0",
        type: { state: "post", completed: true, shortDetail: "Final" },
      }
    : { period: 0, displayClock: "0.0", type: { state: "pre", completed: false, shortDetail: "" } };
  const sides = [
    { id: home, homeAway: "home", ...(score && { score: score[0] }) },
    { id: away, homeAway: "away", ...(score && { score: score[1] }) },
  ];
  const competition = {
    date: start,
    type: { abbreviation: "STD" },
    notes: [],
    timeValid: true,
    neutralSite: false,
    status,
    venue,
    competitors: sides,
    broadcasts: [],
  };
  return { events: [{ id, date: start, season: { type: 2 }, competitions: [competition] }] };
}

/** @param {any} event */
function rewindEvent(event) {
  const competition = event.competitions[0];
  competition.status = { period: 0, type: { state: "pre", completed: false, shortDetail: "" } };
  for (const side of competition.competitors) delete side.score;
}

/**
 * ESPN's scoreboards of a season's months as ESPN had them at `now`, each game after it yet to
 * start.
 * @param {Record<string, any>} months
 * @param {number} now
 * @returns {Record<string, any>}
 */
export function rewindEspnMonths(months, now) {
  const rewound = structuredClone(months);
  for (const month of Object.values(rewound))
    for (const event of month.events) if (Date.parse(event.date) > now) rewindEvent(event);
  return rewound;
}

/** @typedef {ReturnType<typeof import("../shared/worker/espn-basketball.js").createEspnBasketball>} EspnLeague */

/** @param {string} espnId */
export const nameGameId = (espnId) => `game-${espnId}`;

/**
 * A builder of a league's recorded season's snapshot from ESPN's answers, as of `now` unless the
 * build's options say when, and the store's id it gives each of ESPN's games, by `nameGameId`.
 * @param {EspnLeague} league
 * @param {{ months: Record<string, any>, standings: any }} recorded ESPN's scoreboard of each month of
 *   the season, and its standings
 * @param {{ season: number, now: string }} asOf
 */
export function createSeasonBuilder(league, recorded, { season, now }) {
  const recordedMonths = Object.values(recorded.months);
  const gameIds = new Map(
    recordedMonths
      .flatMap((month) => month.events)
      .map((event) => [event.id, nameGameId(event.id)]),
  );
  /**
   * @param {{ months?: any[], days?: any[], standings?: any }} [reads]
   * @param {Partial<Parameters<EspnLeague["buildSnapshot"]>[1]>} [options]
   */
  const buildSeason = (
    { months = recordedMonths, days = [], standings = recorded.standings } = {},
    options = {},
  ) =>
    league.buildSnapshot(
      { espn: league.readEspnSeason(months, days), standings },
      { season, gameIds, now: Date.parse(now), ...options },
    );
  return { buildSeason, gameIds };
}

/**
 * A league's standings read from ESPN's tables, as of the games its months list.
 * @param {EspnLeague} league
 * @param {Record<string, any>} months ESPN's scoreboard of each month of the season
 */
export function createStandingsReader(league, months) {
  const { games } = league.listGames(Object.values(months), []);
  /** @param {any} answers @param {any[] | undefined} saved */
  return (answers, saved) => league.readStandings(answers, saved, games);
}
