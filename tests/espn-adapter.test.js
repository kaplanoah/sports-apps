import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { listOutPlayers } from "../apps/wnba/worker/src/injuries.js";
import { listInjuredPlayers } from "../apps/mlb/worker/src/injuries.js";
import { findTeamCodeByEspnId } from "../apps/wnba/page/js/teams.js";
import {
  describeBasketballLead,
  describeHighlights,
  readNetworkGame,
  fetchInjuryReport,
  listReportedPlayers,
  nameEspnStandingsRequest,
  nameInjuryReportRequest,
  readBackupGames,
  readEspnSeasonGames,
  readEspnStandings,
  trimEspnStandings,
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

test("a recorded ESPN listing rejects malformed channels before it can enter a month cache", () => {
  const { answers } = readRecorded("2026-10-02-espn-scoreboard");
  const event = Object.values(answers)
    .flatMap((answer) => answer.events)
    .find((game) => game.competitions[0].broadcasts?.some((broadcast) => broadcast.names?.length));
  assert.ok(event);
  assert.ok(readNetworkGame(event, findTeamCodeByEspnId).networks.length);
  event.competitions[0].broadcasts.find((broadcast) => broadcast.names?.length).names[0] = {
    value: "private-payload",
  };
  assertInvalidOutput(
    () => readNetworkGame(event, findTeamCodeByEspnId),
    /Invalid sports data at networks/,
  );
});

test("each league injury report has its own address", () => {
  assert.equal(
    nameInjuryReportRequest("baseball/mlb"),
    "https://site.api.espn.com/apis/site/v2/sports/baseball/mlb/injuries",
  );
});

const SEASON = readRecorded("2026-12-16-espn-season");
const PLAYOFF_ID = "401918022";

/** @param {any} answer @param {string} id */
const findEvent = (answer, id) => answer.events.find((/** @type {any} */ event) => event.id === id);

test("ESPN's season scoreboards read each game's place, time, state, and series wins, by ESPN's ids", () => {
  const months = Object.values(SEASON.months);
  const { records, rejected } = readEspnSeasonGames(months, findTeamCodeByEspnId);
  assert.equal(rejected, 0);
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
    },
  );
  const regular = records.find((game) => game.start < "2026-09-21");
  assert.ok(regular);
  assert.deepEqual([regular.home.seriesWins, regular.away.seriesWins], [null, null]);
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
    });
  assert.deepEqual(findEvent(trimNetworkAnswer(month), PLAYOFF_ID).competitions[0].notes, [
    { headline: "Semifinals - Game 3" },
  ]);
  delete event.season;
  Object.assign(event.competitions[0], { type: undefined, notes: [] });
  assert.deepEqual(readFacts(month), { seasonType: null, competitionType: null, gameNumber: null });
});

test("a season game its league can't read is counted and left out, and the rest still read", () => {
  const month = SEASON.months["202610"];
  const { records, rejected } = readEspnSeasonGames([month], findTeamCodeByEspnId, (game) => {
    if (game.id === PLAYOFF_ID) throw new Error("unreadable");
    return game;
  });
  assert.equal(rejected, 1);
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
  assert.equal(rejected, 1);
  assert.equal(records.length, month.events.length - 1);
  assert.ok(!records.some((game) => game.id === PLAYOFF_ID));
});

test("a game ESPN postponed or canceled, which it marks over but not completed, reads as yet to be played", () => {
  const month = structuredClone(SEASON.months["202610"]);
  const [competition] = findEvent(month, PLAYOFF_ID).competitions;
  competition.status.type = { state: "post", completed: false, shortDetail: "Postponed" };
  for (const answer of [month, trimNetworkAnswer(month)]) {
    const game = readEspnSeasonGames([answer], findTeamCodeByEspnId).records.find(
      (record) => record.id === PLAYOFF_ID,
    );
    const backup = readBackupGames({ answers: [answer] }, findTeamCodeByEspnId).find(
      (record) => record.start === competition.date,
    );
    for (const read of [game, backup])
      assert.deepEqual([read?.state, read?.status, read?.period], ["pre", "Postponed", null]);
  }
  competition.status.type.completed = true;
  const [completed] = readBackupGames({ answers: [month] }, findTeamCodeByEspnId).filter(
    (record) => record.start === competition.date,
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

test("ESPN's scores standing in for the league's carry each playoff team's series wins", () => {
  const games = readBackupGames({ answers: [SEASON.months["202610"]] }, findTeamCodeByEspnId);
  const game = games.find((record) => record.start === "2026-10-02T01:00Z");
  assert.deepEqual(
    [game?.home, game?.away],
    [
      { team: "LVA", score: 94, seriesWins: 2 },
      { team: "IND", score: 83, seriesWins: 1 },
    ],
  );
});

test("only a game ESPN puts in its playoffs keeps the series wins ESPN hangs on every game two teams play", () => {
  const months = Object.values(SEASON.months);
  const games = readEspnSeasonGames(months, findTeamCodeByEspnId).records;
  const backups = readBackupGames({ answers: months }, findTeamCodeByEspnId);
  const events = months.flatMap((month) => month.events);
  const outside = events.filter((event) => event.season.type !== 3 && event.competitions[0].series);
  assert.ok(outside.length);
  /** @param {any} event */
  const readSeriesWins = (event) =>
    [games.find((game) => game.id === event.id), backups[events.indexOf(event)]].map((game) => [
      game?.home.seriesWins,
      game?.away.seriesWins,
    ]);
  for (const event of outside)
    assert.deepEqual(readSeriesWins(event), [
      [null, null],
      [null, null],
    ]);
  const playoff = findEvent(SEASON.months["202610"], PLAYOFF_ID);
  assert.deepEqual(readSeriesWins(playoff), [
    [2, 1],
    [2, 1],
  ]);
  const unmarked = structuredClone(SEASON.months["202610"]);
  delete findEvent(unmarked, PLAYOFF_ID).season;
  const [game] = readEspnSeasonGames([unmarked], findTeamCodeByEspnId).records.filter(
    (record) => record.id === PLAYOFF_ID,
  );
  assert.deepEqual([game.home.seriesWins, game.away.seriesWins], [null, null]);
});

test("ESPN's standings read one row for each team, under its conference or league-wide", () => {
  const league = readEspnStandings(SEASON.standings.league, findTeamCodeByEspnId);
  const conferences = readEspnStandings(SEASON.standings.conferences, findTeamCodeByEspnId);
  assert.deepEqual([league.rejected, conferences.rejected], [0, 0]);
  assert.equal(league.rows.length, 15);
  assert.deepEqual(
    conferences.rows.map((row) => row.team).sort(),
    league.rows.map((row) => row.team).sort(),
  );
  assert.deepEqual(new Set(league.rows.map((row) => row.group)), new Set([null]));
  assert.deepEqual(conferences.rows.filter((row) => row.group === "Eastern Conference").length, 7);
  assert.deepEqual(league.rows[0], {
    team: "MIN",
    group: null,
    seed: 1,
    wins: 33,
    losses: 11,
    gamesBack: 0,
    clincher: "*",
    streak: "W 1",
    lastTen: "6-4",
    pointsFor: 90.8,
    pointsAgainst: 83.7,
    pointDifferential: 316,
    home: "15-7",
    road: "18-4",
  });
});

test("a standings row for a team the league doesn't know is counted and left out", () => {
  const answer = structuredClone(SEASON.standings.league);
  answer.standings.entries[0].team.id = "999";
  const { rows, rejected } = readEspnStandings(answer, findTeamCodeByEspnId);
  assert.equal(rejected, 1);
  assert.equal(rows.length, 14);
  assert.ok(!rows.some((row) => row.team === "MIN"));
});

test('a standings stat ESPN leaves blank, writes as "-", or gives no text for reads as none', () => {
  const answer = structuredClone(SEASON.standings.league);
  const [entry] = answer.standings.entries;
  const setStat = (/** @type {string} */ name, /** @type {unknown} */ displayValue) => {
    entry.stats.find((/** @type {any} */ stat) => stat.name === name).displayValue = displayValue;
  };
  setStat("clincher", "-");
  setStat("streak", " ");
  setStat("Home", undefined);
  setStat("avgPointsFor", null);
  setStat("avgPointsAgainst", " ");
  setStat("playoffSeed", "-");
  const team = findTeamCodeByEspnId(String(entry.team.id));
  const row = readEspnStandings(answer, findTeamCodeByEspnId).rows.find(
    (read) => read.team === team,
  );
  assert.ok(row);
  assert.deepEqual(
    [row.clincher, row.streak, row.home, row.pointsFor, row.pointsAgainst, row.seed],
    [null, null, null, null, null, null],
  );
  assert.equal(row.gamesBack, 0);
});

test("trimmed standings keep only what the reader reads, and read the same", () => {
  for (const answer of [SEASON.standings.league, SEASON.standings.conferences]) {
    const padded = structuredClone(answer);
    const [entry] = padded.standings?.entries ?? padded.children[0].standings.entries;
    entry.team.logo = "private-payload";
    entry.stats.push({ name: "divisionWinPercent", displayValue: "private-payload" });
    const trimmed = trimEspnStandings(padded);
    assert.deepEqual(trimmed, answer);
    assert.deepEqual(trimEspnStandings(trimmed), trimmed);
    assert.deepEqual(
      readEspnStandings(trimmed, findTeamCodeByEspnId),
      readEspnStandings(padded, findTeamCodeByEspnId),
    );
  }
});

test("each league's standings have their own address, league-wide or by conference", () => {
  const site = "https://site.api.espn.com/apis/v2/sports/basketball/wnba/standings?season=2026";
  assert.equal(nameEspnStandingsRequest("basketball/wnba", 2026), site);
  assert.equal(
    nameEspnStandingsRequest("basketball/wnba", 2026, { isLeagueWide: true }),
    `${site}&level=1`,
  );
});
