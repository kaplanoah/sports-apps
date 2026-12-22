import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { listOutPlayers } from "../apps/wnba/worker/src/injuries.js";
import { listInjuredPlayers } from "../apps/mlb/worker/src/injuries.js";
import { findTeamCodeByEspnId } from "../apps/wnba/page/js/teams.js";
import { findTeamCodeByEspnId as findNbaTeam } from "../apps/nba/page/js/teams.js";
import {
  describeBasketballLead,
  describeEspnBoxScore,
  describeHighlights,
  fetchInjuryReport,
  listReportedPlayers,
  nameInjuryReportRequest,
  listEspnSeasonGames,
  listRecentEspnDays,
  readEspnPlayerStats,
  readEspnSeasonGames,
  trimNetworkAnswer,
} from "../shared/worker/espn-adapter.js";

const REPORT = {
  injuries: [
    {
      id: "19",
      injuries: [
        {
          status: "15-Day-IL",
          date: "2026-10-03T18:34Z",
          shortComment: "Treinen (shoulder) hasn't been ruled out for a return.",
          athlete: { firstName: "Blake", lastName: "Treinen" },
          details: {
            type: "Shoulder",
            side: "Right",
            detail: "Inflammation",
            fantasyStatus: { abbreviation: "15-Day IL" },
          },
        },
        {
          status: "Day-To-Day",
          date: "not a date",
          shortComment: "Out",
          athlete: { firstName: "Teoscar", lastName: "Hernández" },
          details: {},
        },
        { status: "15-Day-IL" },
      ],
    },
    { id: "999", injuries: [{ status: "Out", athlete: { firstName: "No", lastName: "One" } }] },
  ],
};
const findTeam = (/** @type {string} */ id) => (id === "19" ? "LAD" : null);

test("a league's report lists each team's players with a status it shows, by their names' letters, with why, ESPN's status, RotoWire's sentence, and when ESPN changed it", () => {
  assert.deepEqual(listReportedPlayers(REPORT, { findTeam, isShown: () => true }), {
    LAD: [
      {
        name: "blaketreinen",
        status: "15-Day-IL",
        reason: "Right shoulder inflammation",
        fantasyStatus: "15-Day IL",
        sentence: "Treinen (shoulder) hasn't been ruled out for a return.",
        updated: "2026-10-03T18:34:00.000Z",
      },
      {
        name: "teoscarhernandez",
        status: "Day-To-Day",
        reason: null,
        fantasyStatus: null,
        sentence: null,
        updated: null,
      },
    ],
  });
});

test("a status the league doesn't show, a team it doesn't know, and an entry without a player are left out", () => {
  const listed = listReportedPlayers(REPORT, {
    findTeam,
    isShown: (status) => status === "Day-To-Day",
  });
  assert.deepEqual(Object.keys(listed), ["LAD"]);
  assert.deepEqual(
    listed.LAD.map((player) => player.name),
    ["teoscarhernandez"],
  );
  assert.deepEqual(listReportedPlayers(null, { findTeam, isShown: () => true }), {});
});

test("a report ESPN answers with something other than JSON says what came back", async () => {
  const fetchImpl = async () => new Response("");
  await assert.rejects(fetchInjuryReport(fetchImpl, "basketball/wnba"), {
    message: "ESPN answered its injury report with nothing rather than data",
  });
});

/** @param {string} name */
const readRecorded = (name) =>
  JSON.parse(
    readFileSync(new URL(`../apps/wnba/tests/fixtures/${name}.json`, import.meta.url), "utf8"),
  );

/** @param {() => unknown} read @param {RegExp} path */
function assertInvalidOutput(read, path) {
  assert.throws(read, (error) => {
    assert.ok(error instanceof Error);
    assert.match(error.message, path);
    assert.doesNotMatch(error.message, /private-payload/);
    return true;
  });
}

test("recorded injuries reject an invalid fantasy status before a league keeps its shown players", () => {
  const report = readRecorded("2026-10-11-espn-injuries").report;
  const league = { findTeam: findTeamCodeByEspnId, isShown: () => true };
  assert.ok(listReportedPlayers(report, league).ATL.length);
  report.injuries[0].injuries[0].details.fantasyStatus.abbreviation = 42;
  assertInvalidOutput(
    () => listReportedPlayers(report, league),
    /Invalid sports data at ATL.0.fantasyStatus/,
  );
  assertInvalidOutput(() => listOutPlayers(report), /Invalid sports data at ATL.0.fantasyStatus/);
  const baseball = structuredClone(REPORT);
  baseball.injuries[0].injuries[0].details.fantasyStatus.abbreviation = 42;
  assertInvalidOutput(
    () => listInjuredPlayers(baseball),
    /Invalid sports data at LAD.0.fantasyStatus/,
  );
});

test("malformed injuries outside a league's shown players do not block its usable report", async () => {
  const report = readRecorded("2026-10-11-espn-injuries").report;
  const omitted = structuredClone(report.injuries[0].injuries[0]);
  omitted.status = "Day-To-Day";
  omitted.details.fantasyStatus.abbreviation = 42;
  report.injuries[0].injuries.push(omitted);
  report.injuries.push({ id: "unknown", injuries: [omitted] });
  const fetched = await fetchInjuryReport(
    async () => new Response(JSON.stringify(report)),
    "basketball/wnba",
  );
  assert.deepEqual(
    listOutPlayers(fetched),
    listOutPlayers(readRecorded("2026-10-11-espn-injuries").report),
  );
  const baseball = structuredClone(REPORT);
  baseball.injuries[1].injuries[0].details = { fantasyStatus: { abbreviation: 42 } };
  const fetchedBaseball = await fetchInjuryReport(
    async () => new Response(JSON.stringify(baseball)),
    "baseball/mlb",
  );
  assert.deepEqual(listInjuredPlayers(fetchedBaseball), listInjuredPlayers(REPORT));
});

test("a recorded lead rejects a malformed scoring play without exposing its payload", () => {
  const { summary } = readRecorded("2026-10-01-espn-lead");
  const rules = { regulationPeriods: 4, quarterSeconds: 600, overtimeSeconds: 300 };
  assert.deepEqual(describeBasketballLead(summary, rules).scores[1], [35, 2, 0]);
  summary.plays.find((play) => play.scoringPlay).awayScore = "private-payload";
  assertInvalidOutput(
    () => describeBasketballLead(summary, rules),
    /Invalid sports data at scores.1.1/,
  );
});

test("recorded highlights reject a malformed recap still without exposing its payload", () => {
  const { summary } = readRecorded("2026-10-01-espn-highlights");
  assert.ok(describeHighlights("game", summary).recap.still);
  summary.videos[0].thumbnail = { value: "private-payload" };
  assertInvalidOutput(
    () => describeHighlights("game", summary),
    /Invalid sports data at recap.still/,
  );
});

test("each league injury report has its own address", () => {
  assert.equal(
    nameInjuryReportRequest("baseball/mlb"),
    "https://site.api.espn.com/apis/site/v2/sports/baseball/mlb/injuries",
  );
});

test("a player's season counts are her unrounded averages times her games, not the one-decimal figures ESPN shows", () => {
  const totals = readRecorded("2026-12-20-espn-totals").totals[2026];
  const wilson = readEspnPlayerStats(totals).players.find((player) => player.id === "3149391");
  assert.deepEqual(
    {
      games: wilson?.games,
      points: wilson?.points,
      rebounds: wilson?.rebounds,
      assists: wilson?.assists,
      fieldGoals: wilson?.fieldGoals,
    },
    { games: 41, points: 1073, rebounds: 384, assists: 132, fieldGoals: [378, 717] },
  );
});

const SEASON = readRecorded("2026-12-20-espn-season");
const PLAYOFF_ID = "401918022";

/** @param {any} answer @param {string} id */
const findEvent = (answer, id) => answer.events.find((/** @type {any} */ event) => event.id === id);

test("ESPN's season scoreboards read each game's place, time, state, and series wins, by ESPN's ids", () => {
  const months = Object.values(SEASON.months);
  const { records, rejected } = readEspnSeasonGames(months, findTeamCodeByEspnId);
  assert.equal(rejected.size, 0);
  assert.equal(records.length, months.flatMap((month) => month.events).length);
  assert.deepEqual(
    records.find((game) => game.id === PLAYOFF_ID),
    {
      id: PLAYOFF_ID,
      start: "2026-10-02T01:00Z",
      isTimeSet: true,
      state: "final",
      status: "Final",
      period: 4,
      clock: null,
      home: { team: "LVA", score: 94, seriesWins: 2 },
      away: { team: "IND", score: 83, seriesWins: 1 },
      arena: { name: "Michelob ULTRA Arena", city: "Las Vegas", state: "NV" },
      isNeutral: false,
      networks: ["USA Net", "CNBC"],
    },
  );
  const regular = records.find((game) => game.start < "2026-09-21");
  assert.ok(regular);
  assert.deepEqual([regular.home.seriesWins, regular.away.seriesWins], [null, null]);
});

test("a side ESPN names by an id no team has is an unknown team, and one still to be decided isn't", () => {
  /** @param {string} id */
  const readHostedBy = (id) => {
    const month = structuredClone(SEASON.months["202610"]);
    const home = findEvent(month, PLAYOFF_ID).competitions[0].competitors.find(
      (/** @type {any} */ side) => side.homeAway === "home",
    );
    home.id = id;
    /** @type {Map<string, boolean>} */
    const unknown = new Map();
    readEspnSeasonGames([month], findTeamCodeByEspnId, (game, { hasUnknownTeam }) => {
      unknown.set(game.id, hasUnknownTeam);
      return game;
    });
    return unknown.get(PLAYOFF_ID);
  };
  assert.equal(readHostedBy("99"), true);
  assert.equal(readHostedBy("-2"), false);
});

test("a league reads each season game with ESPN's part of the season, kind of game, and game number, kept when the month is trimmed", () => {
  const month = structuredClone(SEASON.months["202610"]);
  const event = findEvent(month, PLAYOFF_ID);
  event.season = { type: 3 };
  Object.assign(event.competitions[0], {
    type: { abbreviation: "SEMI" },
    notes: [
      { type: "event", headline: "Semifinals - Game 3" },
      { type: "event", headline: "private-payload" },
    ],
  });
  /** @type {(answer: any) => any} */
  const readFacts = (answer) =>
    readEspnSeasonGames([answer], findTeamCodeByEspnId, (game, facts) => ({
      ...game,
      facts,
    })).records.find((game) => game.id === PLAYOFF_ID).facts;
  for (const answer of [month, trimNetworkAnswer(month)])
    assert.deepEqual(readFacts(answer), {
      seasonType: 3,
      competitionType: "SEMI",
      gameNumber: 3,
      teamNames: { home: "Las Vegas", away: "Indiana" },
      hasUnknownTeam: false,
    });
  assert.deepEqual(findEvent(trimNetworkAnswer(month), PLAYOFF_ID).competitions[0].notes, [
    { headline: "Semifinals - Game 3" },
  ]);
  delete event.season;
  Object.assign(event.competitions[0], { type: undefined, notes: [] });
  assert.deepEqual(readFacts(month), {
    seasonType: null,
    competitionType: null,
    gameNumber: null,
    teamNames: { home: "Las Vegas", away: "Indiana" },
    hasUnknownTeam: false,
  });
});

test("a season game its league can't read is counted and left out, and the rest still read", () => {
  const month = SEASON.months["202610"];
  const { records, rejected } = readEspnSeasonGames([month], findTeamCodeByEspnId, (game) => {
    if (game.id === PLAYOFF_ID) throw new Error("unreadable");
    return game;
  });
  assert.equal(rejected.size, 1);
  assert.equal(records.length, month.events.length - 1);
});

test("a season game's score reads whether ESPN sends it as text or a number, and one it gives no score for reads as none", () => {
  const month = structuredClone(SEASON.months["202610"]);
  const [home, away] = findEvent(month, PLAYOFF_ID).competitions[0].competitors;
  home.score = 94;
  away.score = "--";
  const game = readEspnSeasonGames([month], findTeamCodeByEspnId).records.find(
    (record) => record.id === PLAYOFF_ID,
  );
  assert.deepEqual([game?.[home.homeAway].score, game?.[away.homeAway].score], [94, null]);
});

test("a season game ESPN moves to a neutral site, holds without a time, or plays nowhere named reads so", () => {
  const month = structuredClone(SEASON.months["202610"]);
  const [competition] = findEvent(month, PLAYOFF_ID).competitions;
  Object.assign(competition, { neutralSite: true, timeValid: false, venue: { fullName: "Arena" } });
  const game = readEspnSeasonGames([month], findTeamCodeByEspnId).records.find(
    (record) => record.id === PLAYOFF_ID,
  );
  assert.deepEqual([game?.isNeutral, game?.isTimeSet, game?.arena], [true, false, null]);
});

test("a season game ESPN's scoreboard can't say is counted and left out, and the rest still read", () => {
  const month = structuredClone(SEASON.months["202610"]);
  findEvent(month, PLAYOFF_ID).competitions[0].date = "private-payload";
  const { records, rejected } = readEspnSeasonGames([month], findTeamCodeByEspnId);
  assert.equal(rejected.size, 1);
  assert.equal(records.length, month.events.length - 1);
  assert.ok(!records.some((game) => game.id === PLAYOFF_ID));
});

test("a season game whose channels ESPN's scoreboard garbles is left out with them", () => {
  const month = structuredClone(SEASON.months["202610"]);
  const event = month.events.find((game) =>
    game.competitions[0].broadcasts?.some((broadcast) => broadcast.names?.length),
  );
  assert.ok(event);
  const [read] = readEspnSeasonGames([{ events: [event] }], findTeamCodeByEspnId).records;
  assert.ok(read.networks.length);
  event.competitions[0].broadcasts.find((broadcast) => broadcast.names?.length).names[0] = {
    value: "private-payload",
  };
  const { records, rejected } = readEspnSeasonGames([month], findTeamCodeByEspnId);
  assert.equal(rejected.size, 1);
  assert.ok(!records.some((game) => game.id === event.id));
});

test("a season game ESPN's scoreboards can't say is counted against each kind that listed it", () => {
  const month = structuredClone(SEASON.months["202610"]);
  findEvent(month, PLAYOFF_ID).competitions[0].date = "private-payload";
  const day = { events: [findEvent(month, PLAYOFF_ID)] };
  const read = (/** @type {any[]} */ days) =>
    listEspnSeasonGames([month], days, findTeamCodeByEspnId).rejected;
  assert.deepEqual(
    [read([day]), read([])],
    [
      { months: 1, days: 1 },
      { months: 1, days: 0 },
    ],
  );
});

test("a game ESPN postponed or canceled, which it marks over but not completed, reads as yet to be played", () => {
  const month = structuredClone(SEASON.months["202610"]);
  const [competition] = findEvent(month, PLAYOFF_ID).competitions;
  competition.status.type = { state: "post", completed: false, shortDetail: "Postponed" };
  for (const answer of [month, trimNetworkAnswer(month)]) {
    const game = readEspnSeasonGames([answer], findTeamCodeByEspnId).records.find(
      (record) => record.id === PLAYOFF_ID,
    );
    assert.deepEqual([game?.state, game?.status, game?.period], ["pre", "Postponed", null]);
  }
  competition.status.type.completed = true;
  const completed = readEspnSeasonGames([month], findTeamCodeByEspnId).records.find(
    (record) => record.id === PLAYOFF_ID,
  );
  assert.equal(completed?.state, "final");
});

test("a month kept for its games keeps only the city and state of each arena's address", () => {
  const month = structuredClone(SEASON.months["202610"]);
  const { venue } = findEvent(month, PLAYOFF_ID).competitions[0];
  venue.address = { ...venue.address, zipCode: "private-payload", country: "USA" };
  const trimmed = trimNetworkAnswer(month);
  assert.deepEqual(findEvent(trimmed, PLAYOFF_ID).competitions[0].venue.address, {
    city: "Las Vegas",
    state: "NV",
  });
});

test("only a game ESPN puts in its playoffs keeps the series wins ESPN hangs on every game two teams play", () => {
  const months = Object.values(SEASON.months);
  const games = readEspnSeasonGames(months, findTeamCodeByEspnId).records;
  const events = months.flatMap((month) => month.events);
  const outside = events.filter((event) => event.season.type !== 3 && event.competitions[0].series);
  assert.ok(outside.length);
  /** @param {any} event */
  const readSeriesWins = (event) => {
    const game = games.find((record) => record.id === event.id);
    return [game?.home.seriesWins, game?.away.seriesWins];
  };
  for (const event of outside) assert.deepEqual(readSeriesWins(event), [null, null]);
  const playoff = findEvent(SEASON.months["202610"], PLAYOFF_ID);
  assert.deepEqual(readSeriesWins(playoff), [2, 1]);
  const unmarked = structuredClone(SEASON.months["202610"]);
  delete findEvent(unmarked, PLAYOFF_ID).season;
  const [game] = readEspnSeasonGames([unmarked], findTeamCodeByEspnId).records.filter(
    (record) => record.id === PLAYOFF_ID,
  );
  assert.deepEqual([game.home.seriesWins, game.away.seriesWins], [null, null]);
});

test("yesterday is the Eastern day before, across a clock change", () => {
  assert.deepEqual(listRecentEspnDays(Date.parse("2027-03-15T04:30Z")), ["20270314", "20270315"]);
  assert.deepEqual(listRecentEspnDays(Date.parse("2026-11-02T04:30Z")), ["20261031", "20261101"]);
});

// ESPN's summary of an NBA game under way, recorded with one team in the bonus and the other not.
const LIVE_GAME = JSON.parse(
  readFileSync(
    new URL("../apps/nba/tests/fixtures/2026-12-20-espn-live-game.json", import.meta.url),
    "utf8",
  ),
);

/** @param {any} summary */
const describeLiveBoxScore = (summary) =>
  describeEspnBoxScore(summary, { id: LIVE_GAME.eventId }, new Map(), findNbaTeam);

test("a game ESPN follows live gives each team's timeouts left, and one it doesn't gives none", () => {
  const live = describeLiveBoxScore(LIVE_GAME.summary);
  assert.deepEqual(
    [live.state, live.away.team, live.away.timeouts, live.home.team, live.home.timeouts],
    ["live", "WAS", 6, "BKN", 6],
  );
  const unfollowed = structuredClone(LIVE_GAME.summary);
  unfollowed.header.competitions[0].timeoutsAvailable = false;
  const box = describeLiveBoxScore(unfollowed);
  assert.deepEqual([box.away.timeouts, box.home.timeouts], [null, null]);
});

test("a game ESPN follows live says which team is in the bonus, and one it doesn't says neither", () => {
  const live = describeLiveBoxScore(LIVE_GAME.summary);
  assert.deepEqual([live.away.isInBonus, live.home.isInBonus], [true, false]);
  const unfollowed = structuredClone(LIVE_GAME.summary);
  unfollowed.header.competitions[0].timeoutsAvailable = false;
  const box = describeLiveBoxScore(unfollowed);
  assert.deepEqual([box.away.isInBonus, box.home.isInBonus], [false, false]);
});
