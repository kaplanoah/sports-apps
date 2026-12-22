// Shared ESPN sports-data adapter; league mappings and basketball rules are supplied by callers.
import { readNameLetters } from "./player-name.js";
import {
  ReportedPlayers,
  GameLead,
  Highlights,
  BasketballBoxScore,
  EspnSeasonGame,
  EspnRoster,
  EspnPlayerStats,
  validateSportsData,
} from "./sports-schema.js";
import { fetchFeedJson } from "./upstream.js";
import { addDays, readEasternDay } from "#shared/days.js";
import { hasBothTeams, mapById } from "#shared/nearest-games.js";
import { readStoryLead } from "./story-lead.js";
import { readClockSeconds } from "./basketball-season.js";

export const ESPN_VENDOR = "espn";
const ESPN_SITE = "https://site.api.espn.com/apis/site/v2/sports";
// ESPN answers any caller; an app names itself with `nameEspnHeaders`.
const JSON_HEADERS = { accept: "application/json" };

/**
 * The headers an app asks ESPN with, naming the app as the caller.
 * @param {string} userAgent
 */
export const nameEspnHeaders = (userAgent) => ({ ...JSON_HEADERS, "user-agent": userAgent });
// ESPN's word for a detail it doesn't know.
const NO_DETAIL = "Not Specified";
// Where ESPN's word isn't the league's.
const REASON_WORDS = { Personal: "Personal reasons" };
// A name that keeps its capital in the middle of a reason.
const PROPER_WORDS = new Set(["Achilles"]);

/** @typedef {import("./sports-schema.js").ReportedPlayerRecord} ReportedPlayer */

// ESPN's report lists today's injuries across a league, with RotoWire's sentence and its date.
// A league supplies team mappings and shown statuses, matching players by their names' letters.
/**
 * The address of a league's report.
 * @param {string} sport ESPN's sport and league, as "basketball/wnba"
 */
export const nameInjuryReportRequest = (sport) => `${ESPN_SITE}/${sport}/injuries`;

/**
 * A league's report of today.
 * @param {(input: string, init: object) => Promise<Response>} fetchImpl
 * @param {string} sport
 * @param {{ headers?: Record<string, string>, cacheSeconds?: number | null }} [options]
 */
export const fetchInjuryReport = (
  fetchImpl,
  sport,
  { headers = JSON_HEADERS, cacheSeconds = null } = {},
) =>
  fetchFeedJson(fetchImpl, nameInjuryReportRequest(sport), {
    feed: "ESPN",
    path: "its injury report",
    headers,
    cacheSeconds,
  });

// A word in capitals, like ACL, or a name keeps its capitals; any other drops its first.
/** @param {string} word */
const lowerWord = (word) =>
  PROPER_WORDS.has(word) || word === word.toUpperCase() ? word : word.toLowerCase();

/**
 * What's wrong, in a phrase that reads on its own: the side, what's hurt, and what's wrong with it,
 * as "Left knee surgery", or null when ESPN doesn't say.
 * @param {{ type?: string, side?: string, detail?: string } | undefined} details
 */
export function describeOutReason({ type, side, detail } = {}) {
  if (!type) return null;
  const words = [side, REASON_WORDS[/** @type {"Personal"} */ (type)] ?? type, detail]
    .filter((part) => part && part !== NO_DETAIL)
    .join(" ")
    .split(" ");
  return [words[0], ...words.slice(1).map(lowerWord)].join(" ");
}

// RotoWire's sentence for a player it knows nothing more about is the one word.
/** @param {unknown} comment */
function readSentence(comment) {
  const sentence = typeof comment === "string" ? comment.trim() : "";
  return sentence && sentence.toLowerCase() !== "out" ? sentence : null;
}

/** @param {unknown} date */
function readTime(date) {
  const time = Date.parse(String(date ?? ""));
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
}

/**
 * @param {any} injury one of a team's injuries in ESPN's report
 * @returns {ReportedPlayer}
 */
const describeReportedPlayer = (injury) => ({
  name: readNameLetters(`${injury.athlete.firstName ?? ""} ${injury.athlete.lastName ?? ""}`),
  status: String(injury.status ?? ""),
  reason: describeOutReason(injury.details),
  fantasyStatus: injury.details?.fantasyStatus?.abbreviation ?? null,
  sentence: readSentence(injury.shortComment),
  updated: readTime(injury.date),
});

/**
 * The players a report lists with a status the league shows, by the league's own team codes,
 * leaving out a team the league doesn't know.
 * @param {any} report
 * @param {{ findTeam: (espnId: string) => string | null, isShown: (status: string) => boolean }} league
 * @returns {Record<string, ReportedPlayer[]>}
 */
export function listReportedPlayers(report, { findTeam, isShown }) {
  /** @type {Record<string, ReportedPlayer[]>} */
  const byTeam = {};
  for (const entry of report?.injuries ?? []) {
    const team = findTeam(String(entry.id));
    if (!team) continue;
    byTeam[team] = (entry.injuries ?? [])
      .filter((/** @type {any} */ injury) => injury.athlete && isShown(String(injury.status)))
      .map(describeReportedPlayer);
  }
  return validateSportsData(ReportedPlayers, byTeam);
}

const ESPN_GAME_STATES = { pre: "pre", in: "live", post: "final" };

/**
 * A game's state as ESPN's status names it. ESPN marks a postponed or canceled game "post" without
 * completing it, and that game has yet to be played.
 * @param {any} status ESPN's status of a game
 */
function readEspnGameState(status) {
  if (status?.type?.state === "post" && status.type.completed === false) return "pre";
  return ESPN_GAME_STATES[status?.type?.state] ?? "pre";
}

// ESPN's scoreboard gives each score as text, and a game takes one only as a number.
/** @param {unknown} score */
function readEspnScore(score) {
  const value = typeof score === "string" && score.trim() !== "" ? Number(score) : score;
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

// An ESPN scoreboard game's competition, when it starts, and its teams, home and away, each as
// `readCompetitorDetails` reads it.
/**
 * @param {any} event
 * @param {(competitor: any) => object} readCompetitorDetails
 */
function readEspnEvent(event, readCompetitorDetails, findTeam) {
  const competition = event.competitions?.[0] ?? {};
  const sides = Object.fromEntries(
    (competition.competitors ?? []).map((competitor) => [
      competitor.homeAway,
      {
        team: findTeam(competitor.id ?? competitor.team?.id),
        ...readCompetitorDetails(competitor),
      },
    ]),
  );
  return { competition, start: competition.date ?? event.date, home: sides.home, away: sides.away };
}

// Where a game stands, as ESPN's status says: its state, its status line, and its period and clock
// once they count.
/** @param {any} status */
function readEspnStatus(status) {
  const state = readEspnGameState(status);
  return {
    state,
    status: status?.type?.shortDetail?.trim() || "",
    period: state === "pre" ? null : (status?.period ?? null),
    clock: state === "live" ? (status?.displayClock ?? null) : null,
  };
}

const ESPN_PLAYOFFS = 3;

// ESPN hangs a season's playoff series between two teams on every game they play that season, so
// only a game ESPN puts in its playoffs keeps its series wins.
/** @param {any} event */
const readPlayoffSeries = (event) =>
  event.season?.type === ESPN_PLAYOFFS ? event.competitions?.[0]?.series : undefined;

// ESPN's series on a game counts each team's wins by the team's ESPN id.
/** @param {any} event */
function readSeriesSides(event) {
  const wins = new Map(
    (readPlayoffSeries(event)?.competitors ?? []).map((/** @type {any} */ side) => [
      String(side.id),
      side.wins,
    ]),
  );
  return (/** @type {any} */ competitor) => {
    const seriesWins = wins.get(String(competitor.id));
    return {
      score: readEspnScore(competitor.score),
      seriesWins: Number.isInteger(seriesWins) ? seriesWins : null,
    };
  };
}

/** @param {any} venue */
function readEspnArena(venue) {
  const city = venue?.address?.city?.trim();
  if (!city) return null;
  return { name: venue.fullName?.trim() ?? "", city, state: venue.address.state?.trim() ?? "" };
}

/** @param {any} event @param {(id: string) => string | null} findTeam */
function readEspnSeasonGame(event, findTeam) {
  const { competition, start, home, away } = readEspnEvent(event, readSeriesSides(event), findTeam);
  return validateSportsData(EspnSeasonGame, {
    id: event.id == null ? "" : String(event.id),
    start: start ?? null,
    isTimeSet: competition.timeValid === true,
    ...readEspnStatus(competition.status ?? event.status),
    home,
    away,
    arena: readEspnArena(competition.venue),
    isNeutral: competition.neutralSite === true,
    networks: listEspnNetworks(competition),
  });
}

/**
 * @typedef {object} EspnCompetitionFacts
 * @property {number | null} seasonType ESPN's number for the part of the season, like 3 for its
 *   playoffs
 * @property {string | null} competitionType ESPN's abbreviation for the kind of game, like a round
 *   or a final
 * @property {number | null} gameNumber a series game's number, which only its note's headline gives
 * @property {{ home: string | null, away: string | null }} teamNames each side's name as ESPN
 *   writes it, which only a game between teams of no club, like an All-Star Game's, needs
 * @property {boolean} hasUnknownTeam whether a side is a team of ESPN's that the league doesn't
 *   know, rather than one still to be decided
 */

/**
 * Whether a side is one of ESPN's teams that the league doesn't know. ESPN numbers its teams from
 * 1, and gives a side still to be decided no such number.
 * @param {any} competitor
 * @param {(id: string) => string | null} findTeam
 */
function isUnknownTeam(competitor, findTeam) {
  const id = competitor.id ?? competitor.team?.id;
  return Number(id) > 0 && findTeam(id) === null;
}

/**
 * What ESPN says of a game's competition, which a league reads by its own numbers and names.
 * @param {any} event
 * @param {(id: string) => string | null} findTeam
 * @returns {EspnCompetitionFacts}
 */
function readEspnCompetitionFacts(event, findTeam) {
  const competition = event.competitions?.[0] ?? {};
  const [, gameNumber] =
    String(competition.notes?.[0]?.headline ?? "").match(/ - Game (\d+)$/) ?? [];
  /** @param {string} homeAway */
  const readTeamName = (homeAway) =>
    (competition.competitors ?? [])
      .find((/** @type {any} */ competitor) => competitor.homeAway === homeAway)
      ?.team?.location?.trim() || null;
  return {
    seasonType: event.season?.type ?? null,
    competitionType: competition.type?.abbreviation ?? null,
    gameNumber: gameNumber === undefined ? null : Number(gameNumber),
    teamNames: { home: readTeamName("home"), away: readTeamName("away") },
    hasUnknownTeam: (competition.competitors ?? []).some((/** @type {any} */ competitor) =>
      isUnknownTeam(competitor, findTeam),
    ),
  };
}

/**
 * A season's games from ESPN's scoreboards, by ESPN's ids, each as the league reads it with its
 * competition's facts, and each game it couldn't read, by ESPN's id.
 * @param {any[]} answers
 * @param {(id: string) => string | null} findTeam
 * @param {(game: any, facts: EspnCompetitionFacts) => any} [readLeagueGame]
 */
export function readEspnSeasonGames(answers, findTeam, readLeagueGame = (game) => game) {
  const records = [];
  /** @type {Set<unknown>} */
  const rejected = new Set();
  for (const event of answers.flatMap((answer) => answer?.events ?? [])) {
    try {
      records.push(
        readLeagueGame(
          readEspnSeasonGame(event, findTeam),
          readEspnCompetitionFacts(event, findTeam),
        ),
      );
    } catch {
      rejected.add(event?.id ?? event);
    }
  }
  return { records, rejected };
}

/** @param {any} side */
const clearScore = (side) => ({ ...side, score: null });

// A month's copy can be hours old, so only a day read now says where a game under way stands.
/**
 * A month's copy of a game as it stood before it began, once it's under way.
 * @param {any} game
 */
const readMonthGame = (game) =>
  game.state === "live"
    ? {
        ...game,
        state: "pre",
        status: "",
        period: null,
        clock: null,
        home: clearScore(game.home),
        away: clearScore(game.away),
      }
    : game;

// An All-Star Game is between teams of no club, which the league reads by their names.
/** @param {any} game */
const isListedGame = (game) => !!game.allStar || hasBothTeams(game);

/**
 * A season's games between two known teams, and its All-Star Game, from ESPN's month scoreboards,
 * each as a day scoreboard read now has it where one lists it, and how many games each kind of
 * scoreboard listed that it couldn't read.
 * @param {any[]} months
 * @param {any[]} days
 * @param {(id: string) => string | null} findTeam
 * @param {(game: any, facts: EspnCompetitionFacts) => any} [readLeagueGame]
 */
export function listEspnSeasonGames(months, days, findTeam, readLeagueGame) {
  const monthly = readEspnSeasonGames(months, findTeam, readLeagueGame);
  const daily = readEspnSeasonGames(days, findTeam, readLeagueGame);
  const byId = mapById(monthly.records.map(readMonthGame));
  for (const game of daily.records) byId.set(game.id, game);
  return {
    games: [...byId.values()].filter(isListedGame),
    rejected: { months: monthly.rejected.size, days: daily.rejected.size },
  };
}

const readGameNumberFacts = (gameNumber) =>
  Number.isInteger(gameNumber) && gameNumber > 0 ? { gameNumber } : {};

const isNational = (broadcast) => broadcast.market === "national";
const isLocal = (broadcast) => !isNational(broadcast);

// What an ESPN scoreboard game is on, its national channels first.
/** @param {any} competition */
function listEspnNetworks(competition) {
  const broadcasts = competition.broadcasts ?? [];
  const ordered = [...broadcasts.filter(isNational), ...broadcasts.filter(isLocal)];
  return [...new Set(ordered.flatMap((broadcast) => broadcast.names ?? []))];
}

// A stored month keeps what its games' listings, scores, series, arenas and competitions read,
// without team profiles, leaders, links or media.
/** @param {any} answer */
export function trimNetworkAnswer(answer) {
  return {
    events: (answer.events ?? []).map((event) => ({
      id: event.id,
      date: event.date,
      season: event.season && { type: event.season.type },
      competitions: (event.competitions ?? []).slice(0, 1).map((competition) => ({
        date: competition.date,
        type: competition.type && { abbreviation: competition.type.abbreviation },
        notes: competition.notes?.slice(0, 1).map(({ headline }) => ({ headline })),
        ...readGameNumberFacts(competition.gameNumber),
        timeValid: competition.timeValid,
        neutralSite: competition.neutralSite,
        status: trimEspnStatus(competition.status),
        venue: competition.venue && {
          fullName: competition.venue.fullName,
          address: competition.venue.address && {
            city: competition.venue.address.city,
            state: competition.venue.address.state,
          },
        },
        series: competition.series && {
          competitors: (competition.series.competitors ?? []).map(({ id, wins }) => ({ id, wins })),
        },
        competitors: (competition.competitors ?? []).map(({ id, homeAway, score, team }) => ({
          id,
          homeAway,
          score,
          team: team && { location: team.location },
        })),
        broadcasts: (competition.broadcasts ?? []).map(({ market, names }) => ({ market, names })),
      })),
    })),
  };
}

/** @param {any} status */
const trimEspnStatus = (status) =>
  status && {
    period: status.period,
    displayClock: status.displayClock,
    type: {
      state: status.type?.state,
      completed: status.type?.completed,
      shortDetail: status.type?.shortDetail,
    },
  };

/** @param {string} sport */
export const nameEspnSite = (sport) => `${ESPN_SITE}/${sport}`;
/** @param {number} ms */
export const formatEspnDay = (ms) => readEasternDay(ms).date.replaceAll("-", "");
/** @param {string} day An ESPN day, like 20260605 */
export const readEspnDayMonth = (day) => day.slice(0, 6);
// Yesterday's too, since a late game is still being played after midnight Eastern. Yesterday is the
// calendar day before, since a day a clock change shortens or lengthens isn't 24 hours.
/**
 * Yesterday's and today's Eastern days, as ESPN names them.
 * @param {number} now
 */
export function listRecentEspnDays(now) {
  const { date } = readEasternDay(now);
  return [addDays(date, -1), date].map((day) => day.replaceAll("-", ""));
}

// A day ESPN didn't answer for is left out, so it doesn't keep the other day's games from counting.
/**
 * Each day's scoreboard that answered, and each day that didn't, with why.
 * @param {string[]} days
 * @param {(day: string) => Promise<any>} fetchDay
 */
export async function readEspnDays(days, fetchDay) {
  const reads = await Promise.allSettled(days.map(fetchDay));
  return {
    answers: reads.flatMap((read) => (read.status === "fulfilled" ? [read.value] : [])),
    missed: reads.flatMap((read, index) =>
      read.status === "rejected" ? [{ day: days[index], error: read.reason }] : [],
    ),
  };
}
/** @param {string} sport @param {string} day */
export const nameEspnDayRequest = (sport, day) => `${nameEspnSite(sport)}/scoreboard?dates=${day}`;
/** @param {string} sport @param {string} month */
export const nameEspnNetworksRequest = (sport, month) =>
  `${nameEspnSite(sport)}/scoreboard?dates=${month}&limit=500`;
/** @param {string} sport @param {string} eventId */
export const nameEspnSummaryRequest = (sport, eventId) =>
  `${nameEspnSite(sport)}/summary?event=${eventId}`;
/**
 * @param {string} sport
 * @param {string} espnTeamId
 * @param {number} season
 */
export const nameEspnRosterRequest = (sport, espnTeamId, season) =>
  `${nameEspnSite(sport)}/teams/${espnTeamId}/roster?season=${season}`;
/**
 * @param {(input: string, init: object) => Promise<Response>} fetchImpl
 * @param {string} url
 * @param {number | null} cacheSeconds
 * @param {Record<string, string>} headers
 */
export const fetchEspnJson = (fetchImpl, url, cacheSeconds, headers) =>
  fetchFeedJson(fetchImpl, url, { feed: "ESPN", headers, cacheSeconds });

/** @param {any} coach */
const nameEspnCoach = (coach) =>
  coach ? `${coach.firstName ?? ""} ${coach.lastName ?? ""}`.trim() || null : null;

/** @param {any} athlete one of the athletes on ESPN's roster */
const describeEspnRosterPlayer = (athlete) => ({
  id: String(athlete.id),
  firstName: athlete.firstName,
  lastName: athlete.lastName,
  displayName: athlete.displayName,
  jersey: athlete.jersey || null,
  position: athlete.position?.abbreviation || null,
  inches: athlete.height || null,
  birthday: athlete.dateOfBirth?.slice(0, 10) ?? null,
  college: athlete.college?.name || null,
  country: athlete.birthPlace?.country || athlete.citizenship || null,
  seasonsPlayed: athlete.experience?.years ?? null,
});

/**
 * A team's roster as ESPN answers it, trimmed to the season it lists, its head coach, and each
 * player's ESPN id, names, number, position, height in inches, birthday, college, country, and
 * how many seasons she has played. An answer that lists no one holds no roster.
 * @param {any} answer
 */
export const readEspnRoster = (answer) =>
  validateSportsData(EspnRoster, {
    season: answer?.season?.year ?? null,
    coach: nameEspnCoach(answer?.coach?.[0]),
    players: Array.isArray(answer?.athletes) ? answer.athletes.map(describeEspnRosterPlayer) : null,
  });

const ESPN_STATISTICS = "https://site.web.api.espn.com/apis/common/v3/sports";
const STATISTICS_PAGE_SIZE = 500;

/**
 * The address of a page of every player's regular-season averages in a season.
 * @param {string} sport
 * @param {number} season
 * @param {number} page counted from 1
 */
export const nameEspnPlayerStatsRequest = (sport, season, page) =>
  `${ESPN_STATISTICS}/${sport}/statistics/byathlete?isqualified=false&limit=${STATISTICS_PAGE_SIZE}&page=${page}&season=${season}&seasontype=2`;

/**
 * Reads one of a player's values by its category and name, as the answer's own list of each
 * category's names orders them. A value the answer doesn't name reads as NaN, which no count takes.
 * @param {any} entry one of the answer's athletes
 * @param {Map<string, string[]>} names
 */
const createStatReader = (entry, names) => (category, name) => {
  const values = entry.categories?.find(
    (/** @type {any} */ each) => each.name === category,
  )?.values;
  const place = names.get(category)?.indexOf(name) ?? -1;
  return place < 0 ? NaN : Number(values?.[place] ?? 0);
};

/**
 * A player's season from ESPN's averages: her games and points as ESPN counts them, and every other
 * count as her average times her games. ESPN's values carry its averages unrounded, unlike the
 * one-decimal figures it shows, so each product is her whole count.
 * @param {any} entry
 * @param {Map<string, string[]>} names
 */
function describeEspnPlayerStats(entry, names) {
  const read = createStatReader(entry, names);
  const games = read("general", "gamesPlayed");
  /** @param {string} category @param {string} name */
  const count = (category, name) => Math.round(read(category, name) * games);
  return {
    id: String(entry.athlete?.id),
    ...readStatsName(entry.athlete),
    displayName: entry.athlete?.displayName,
    team: entry.athlete?.teamId == null ? null : String(entry.athlete.teamId),
    games,
    minutes: Math.round(read("general", "avgMinutes") * games * 10) / 10,
    points: read("offensive", "points"),
    rebounds: count("general", "avgRebounds"),
    assists: count("offensive", "avgAssists"),
    steals: count("defensive", "avgSteals"),
    blocks: count("defensive", "avgBlocks"),
    turnovers: count("offensive", "avgTurnovers"),
    fieldGoals: [
      count("offensive", "avgFieldGoalsMade"),
      count("offensive", "avgFieldGoalsAttempted"),
    ],
    threePointers: [
      count("offensive", "avgThreePointFieldGoalsMade"),
      count("offensive", "avgThreePointFieldGoalsAttempted"),
    ],
    freeThrows: [
      count("offensive", "avgFreeThrowsMade"),
      count("offensive", "avgFreeThrowsAttempted"),
    ],
  };
}

/**
 * A page of ESPN's statistics: the season it lists, how many pages list it, and each player's
 * season on this one.
 * @param {any} answer
 */
export function readEspnPlayerStats(answer) {
  const names = new Map(
    (answer?.categories ?? []).map((/** @type {any} */ category) => [
      category.name,
      category.names,
    ]),
  );
  return validateSportsData(EspnPlayerStats, {
    season: answer?.requestedSeason?.year ?? null,
    pages: answer?.pagination?.pages,
    players: (answer?.athletes ?? []).map((/** @type {any} */ entry) =>
      describeEspnPlayerStats(entry, names),
    ),
  });
}

/** @param {number} period */
const measurePeriod = (period, rules) =>
  period > rules.regulationPeriods ? rules.overtimeSeconds : rules.quarterSeconds;

/**
 * The seconds played when a period's clock reads `clock`, like 7:58 or, in its last minute, 45.2.
 * @param {number} period
 * @param {string} clock
 */
function countSecondsPlayed(period, clock, rules) {
  const before = Array.from({ length: period - 1 }, (_, index) =>
    measurePeriod(index + 1, rules),
  ).reduce((sum, length) => sum + length, 0);
  const left = Math.min(measurePeriod(period, rules), readClockSeconds(String(clock)));
  return Math.round(before + measurePeriod(period, rules) - left);
}

/**
 * @param {any} competition
 * @param {"away" | "home"} place
 */
const findCompetitorCode = (competition, place, findTeam) => {
  const competitor = competition?.competitors?.find((each) => each.homeAway === place);
  return findTeam(competitor?.team?.id ?? competitor?.id);
};

/**
 * The day's ESPN game between the two teams, home and away as asked.
 * @param {any} scoreboard
 * @param {{ away: string, home: string }} teams
 */
export function findEventId(scoreboard, { away, home }, findTeam) {
  const event = (scoreboard?.events ?? []).find((each) => {
    const [competition] = each.competitions ?? [];
    return (
      findCompetitorCode(competition, "away", findTeam) === away &&
      findCompetitorCode(competition, "home", findTeam) === home
    );
  });
  return event?.id == null ? null : String(event.id);
}

/**
 * Each scoring play's time in the game, in seconds from tip-off, with the score after it, from a
 * tied start. A game that went to overtime counts its periods past the fourth.
 * @param {any} summary ESPN's game summary
 */
export function describeBasketballLead(summary, rules) {
  const scores = (summary?.plays ?? [])
    .filter((play) => play.scoringPlay && play.period?.number && play.clock?.displayValue)
    .map((play) => [
      countSecondsPlayed(play.period.number, play.clock.displayValue, rules),
      play.awayScore,
      play.homeScore,
    ]);
  const lastPeriod = Math.max(
    rules.regulationPeriods,
    ...(summary?.plays ?? []).map((play) => play.period?.number ?? 0),
  );
  return validateSportsData(GameLead, {
    periods: lastPeriod,
    isOver: summary?.header?.competitions?.[0]?.status?.type?.completed === true,
    scores: [[0, 0, 0], ...scores],
  });
}

/**
 * When the game ended, from the time ESPN logged its last play, or null before ESPN has it.
 * @param {any} summary ESPN's game summary
 */
export const readEndTime = (summary) =>
  (summary?.plays ?? []).findLast((play) => play.type?.text === "End Game")?.wallclock ?? null;

const RECAP_TITLE = /game highlights$/i;

/** @param {any} video */
const findVideo = (video) => video.links?.source?.HD?.href ?? video.links?.source?.href ?? null;

/**
 * A clip as the sheet shows it, or null for one without a video the phone can play.
 * @param {any} video
 */
function describeClip(video) {
  const url = findVideo(video);
  const title = String(video.headline ?? "").trim();
  if (!url || !title) return null;
  return {
    title,
    length: Number.isFinite(video.duration) ? video.duration : null,
    still: video.thumbnail ?? null,
    video: url,
    expiresAt: video.timeRestrictions?.expirationDate ?? null,
  };
}

/** @param {any} video */
const isRecap = (video) => RECAP_TITLE.test(String(video.headline ?? "").trim());

/** @param {any} video */
const readPublished = (video) => Date.parse(video.originalPublishDate) || 0;

/** @param {any[]} videos */
function describeRecap(videos) {
  const video = videos.find(isRecap);
  const clip = video && describeClip(video);
  return clip ? { ...clip, blurb: String(video.description ?? "").trim() } : null;
}

/** @param {any[]} videos */
const listPlayClips = (videos) =>
  videos
    .filter((video) => !isRecap(video))
    .sort((first, second) => readPublished(first) - readPublished(second))
    .map(describeClip)
    .filter(Boolean);

/** @param {any} article ESPN's story on the game */
function describeStory(article) {
  const title = String(article?.headline ?? "").trim();
  const lead = readStoryLead(article?.story);
  const url = article?.links?.web?.href;
  if (article?.type !== "Recap" || !title || !lead || !url) return null;
  return { title, lead, url: String(url).replace(/^http:/, "https:"), outlet: "ESPN" };
}

/**
 * @param {string} id
 * @param {any} summary ESPN's game summary
 */
export function describeHighlights(id, summary) {
  const videos = summary?.videos ?? [];
  return validateSportsData(Highlights, {
    id,
    recap: describeRecap(videos),
    story: describeStory(summary?.article),
    plays: listPlayClips(videos),
  });
}

/**
 * @param {any[]} statistics a team's stats in ESPN's box score
 * @param {string} name
 */
const readStat = (statistics, name) => statistics.find((stat) => stat.name === name)?.displayValue;

/**
 * @param {any[]} statistics
 * @param {string} name
 */
const readCount = (statistics, name) => Number(readStat(statistics, name) ?? 0);

// ESPN writes shooting as made-attempted, like 22-70.
/** @param {unknown} text */
const readMadeAttempted = (text) =>
  String(text ?? "0-0")
    .split("-")
    .map(Number);

/**
 * @param {any[]} statistics
 * @param {string} name
 */
const readShooting = (statistics, name) => readMadeAttempted(readStat(statistics, name));

// ESPN's team stats count only its players' rebounds, where its plays count the team's too.
/**
 * @param {any} summary ESPN's game summary
 * @param {string} espnId ESPN's id of the team
 */
const countRebounds = (summary, espnId) =>
  (summary.plays ?? []).filter(
    (/** @type {any} */ play) =>
      String(play.team?.id) === espnId && /^(Offensive|Defensive) Rebound$/.test(play.type?.text),
  ).length;

/**
 * A team's players who played, with their stats in `keys`' order.
 * @param {any} summary ESPN's game summary
 * @param {string} espnId ESPN's id of the team
 */
function readTeamAthletes(summary, espnId) {
  const [group] =
    summary.boxscore.players?.find((/** @type {any} */ entry) => String(entry.team?.id) === espnId)
      ?.statistics ?? [];
  const athletes = (group?.athletes ?? []).filter(
    (/** @type {any} */ entry) => !entry.didNotPlay && entry.stats?.length,
  );
  return { keys: group?.keys ?? [], athletes };
}

/**
 * A player's first and last names from ESPN's one name for her. Throws when ESPN gives none.
 * @param {any} athlete one of ESPN's players
 */
function readAthleteName(athlete) {
  const name = splitDisplayName(athlete.displayName);
  if (!name) throw new Error("ESPN's box score names a player with no name");
  return name;
}

/**
 * First and last names from one name, or null for none.
 * @param {unknown} displayName
 */
function splitDisplayName(displayName) {
  const name = typeof displayName === "string" ? displayName.trim() : "";
  if (!name) return null;
  const [firstName, ...lastNames] = name.split(/\s+/);
  return { firstName, lastName: lastNames.join(" ") };
}

/**
 * A player's first and last names as ESPN's statistics give them, or from its one name for her
 * when it gives neither.
 * @param {any} athlete
 */
function readStatsName(athlete) {
  const firstName = athlete?.firstName ?? "";
  const lastName = athlete?.lastName ?? "";
  if (firstName.trim() || lastName.trim()) return { firstName, lastName };
  return splitDisplayName(athlete?.displayName) ?? { firstName, lastName };
}

/**
 * The game's two sides in ESPN's summary, by home or away.
 * @param {any} summary ESPN's game summary
 */
function readCompetitors(summary) {
  const competition = summary?.header?.competitions?.[0];
  return {
    competition,
    sides: Object.fromEntries(
      (competition?.competitors ?? []).map((/** @type {any} */ competitor) => [
        competitor.homeAway,
        competitor,
      ]),
    ),
  };
}

/**
 * Every player ESPN's box score says played, by ESPN's id, with her name, team and number.
 * @param {any} summary ESPN's game summary
 * @param {(espnId: string) => string | null} findTeam
 */
export function listEspnBoxScorePlayers(summary, findTeam) {
  const { competition, sides } = readCompetitors(summary);
  if (readEspnGameState(competition?.status) === "pre" || !summary.boxscore) return [];
  return [sides.away, sides.home].filter(Boolean).flatMap((/** @type {any} */ competitor) => {
    const espnId = String(competitor.team.id);
    return readTeamAthletes(summary, espnId).athletes.map((/** @type {any} */ { athlete }) => ({
      espnId: String(athlete.id),
      ...readAthleteName(athlete),
      team: findTeam(espnId),
      number: athlete.jersey ?? null,
    }));
  });
}

/**
 * @param {any} entry one of ESPN's players in its box score, with her stats in `keys`' order
 * @param {string[]} keys
 * @param {Map<string, string>} playerIds the store's id of each player, by ESPN's
 */
function describeEspnPlayer({ athlete, stats }, keys, playerIds) {
  /** @param {string} key */
  const read = (key) => Number(stats[keys.indexOf(key)] ?? 0);
  /** @param {string} name what ESPN calls the made count, the attempted's name following */
  const readPair = (name) => readMadeAttempted(stats[keys.indexOf(`${name}Made-${name}Attempted`)]);
  return {
    id: playerIds.get(String(athlete.id)) ?? null,
    ...readAthleteName(athlete),
    minutes: read("minutes"),
    points: read("points"),
    rebounds: read("rebounds"),
    assists: read("assists"),
    fouls: read("fouls"),
    stats: {
      fieldGoals: readPair("fieldGoals"),
      threePointers: readPair("threePointFieldGoals"),
      freeThrows: readPair("freeThrows"),
      steals: read("steals"),
      blocks: read("blocks"),
      turnovers: read("turnovers"),
    },
  };
}

/**
 * Whether ESPN follows a game live, counting each team's timeouts and fouls, which it otherwise sends
 * as placeholders or leaves out.
 * @param {any} competition the summary's competition
 */
const isFollowedLive = (competition) => competition.timeoutsAvailable === true;

/**
 * @param {any} competition the summary's competition
 * @param {any} competitor
 */
const readTimeouts = (competition, competitor) =>
  isFollowedLive(competition) && Number.isInteger(competitor.timeoutsRemaining)
    ? competitor.timeoutsRemaining
    : null;

/**
 * Whether a team shoots free throws on each foul the other team commits, which ESPN marks on the
 * team that shoots.
 * @param {any} competition the summary's competition
 * @param {any} competitor
 */
const isInBonus = (competition, competitor) => {
  const state = competitor.fouls?.bonusState;
  return isFollowedLive(competition) && typeof state === "string" && state !== "NONE";
};

/**
 * @param {any} summary ESPN's game summary
 * @param {any} competition the summary's competition
 * @param {any} competitor
 * @param {Map<string, string>} playerIds
 * @param {(espnId: string) => string | null} findTeam
 */
function describeEspnTeam(summary, competition, competitor, playerIds, findTeam) {
  const espnId = String(competitor.team.id);
  const statistics =
    summary.boxscore.teams?.find((/** @type {any} */ entry) => String(entry.team?.id) === espnId)
      ?.statistics ?? [];
  const { keys, athletes } = readTeamAthletes(summary, espnId);
  const players = athletes.map((/** @type {any} */ entry) =>
    describeEspnPlayer(entry, keys, playerIds),
  );
  const benchPoints = players
    .filter((_, place) => !athletes[place].starter)
    .reduce((sum, player) => sum + player.points, 0);
  return {
    team: findTeam(espnId),
    score: Number(competitor.score),
    periods: (competitor.linescores ?? []).map((/** @type {any} */ period) =>
      Number(period.displayValue),
    ),
    timeouts: readTimeouts(competition, competitor),
    isInBonus: isInBonus(competition, competitor),
    stats: {
      fieldGoals: readShooting(statistics, "fieldGoalsMade-fieldGoalsAttempted"),
      threePointers: readShooting(
        statistics,
        "threePointFieldGoalsMade-threePointFieldGoalsAttempted",
      ),
      freeThrows: readShooting(statistics, "freeThrowsMade-freeThrowsAttempted"),
      rebounds: countRebounds(summary, espnId),
      assists: readCount(statistics, "assists"),
      turnovers: readCount(statistics, "totalTurnovers"),
      paintPoints: readCount(statistics, "pointsInPaint"),
      benchPoints,
      biggestLead: readCount(statistics, "largestLead"),
    },
    players,
  };
}

/**
 * How many times a basket tied the game, from ESPN's plays.
 * @param {any} summary
 */
const countTimesTied = (summary) =>
  (summary.plays ?? []).filter(
    (/** @type {any} */ play) =>
      play.scoringPlay && play.awayScore === play.homeScore && play.awayScore > 0,
  ).length;

/**
 * ESPN's summary of a game as its box score, or null before ESPN has one.
 * @param {any} summary ESPN's game summary
 * @param {{ id: string, season?: number, isCupFinal?: boolean, round?: number | null }} game the
 *   store's id for the game, with the facts its box score carries
 * @param {Map<string, string>} playerIds the store's id of each player, by ESPN's
 * @param {(espnId: string) => string | null} findTeam
 */
export function describeEspnBoxScore(summary, game, playerIds, findTeam) {
  const { competition, sides } = readCompetitors(summary);
  const state = readEspnGameState(competition?.status);
  if (state === "pre" || !sides.away || !sides.home || !summary.boxscore) return null;
  const away = describeEspnTeam(summary, competition, sides.away, playerIds, findTeam);
  const home = describeEspnTeam(summary, competition, sides.home, playerIds, findTeam);
  const leadChanges = readStat(summary.boxscore.teams?.[0]?.statistics ?? [], "leadChanges");
  return validateSportsData(BasketballBoxScore, {
    ...game,
    state,
    period: Math.max(away.periods.length, home.periods.length) || null,
    leadChanges: leadChanges === undefined ? null : Number(leadChanges),
    timesTied: countTimesTied(summary),
    away,
    home,
  });
}
