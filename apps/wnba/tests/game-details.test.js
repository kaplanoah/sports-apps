import { LEAGUE_STORE_IDS } from "../../../shared/worker/basketball-season.js";
import { LEAGUE_RECORD_IDS, nameIdentityModeKey } from "../../../shared/worker/identity.js";
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { namePlayerIndexKey } from "#shared/page-search.js";
import { createBoxScoreServer } from "../worker/src/box-score.js";
import { createReadDetail } from "../worker/src/detail-reads.js";
import {
  createBoxScoreReader,
  describeBoxScore,
  nameBoxScoreRequest,
} from "../worker/src/adapters/box-score.js";
import { REQUESTS } from "../worker/src/adapters/wnba.js";
import { nameScoreboardRequest, nameSummaryRequest } from "../worker/src/adapters/lead.js";
import { createPreviewServer } from "../worker/src/preview.js";
import {
  describePreview,
  listUpcomingMeetings,
  nameMeetingsKey,
} from "../worker/src/adapters/preview.js";
import { assertErrorAnswer } from "../../../tests/error-answer.js";
import { readPlayerIndex } from "./player-fixtures.js";
import { isMintedId, nameSchedulePath } from "../../../shared/page/store-path.js";
import { createIdentityDocuments } from "../../../shared/worker/identity-documents.js";
import { identityPolicy } from "../worker/src/identity-policy.js";
import { createDurableObjectContext } from "../../../tests/durable-object-context.js";
import { createJobStorage } from "../../../tests/job-context.js";

const GAMES = JSON.parse(
  readFileSync(`${import.meta.dirname}/fixtures/2026-10-01-games.json`, "utf8"),
);
const NOW = Date.parse(GAMES.now);
// What ESPN answered for the same finals.
const ESPN = JSON.parse(
  readFileSync(`${import.meta.dirname}/fixtures/2026-10-29-espn-box-scores.json`, "utf8"),
);
// Aces at Fever, Game 2, and Valkyries at Wings, Game 2, which went to overtime.
const ACES_AT_FEVER = "1042600122";
const VALKYRIES_AT_WINGS = "1042600112";
// Aces at Fever, Game 3, which hadn't started.
const NEXT_ACES_AT_FEVER = "1042600123";
/** @type {Record<string, { away: string, home: string, start: string }>} */
const TEAMS = {
  [ACES_AT_FEVER]: { away: "LVA", home: "IND", start: "2026-09-29T22:30:00Z" },
  [VALKYRIES_AT_WINGS]: { away: "GSV", home: "DAL", start: "2026-10-01T01:00:00Z" },
  [NEXT_ACES_AT_FEVER]: { away: "IND", home: "LVA", start: "2026-10-03T00:00:00Z" },
};

/**
 * The query a game sheet reads a game's box score with, naming the season it keeps the game in.
 * @param {string} id
 * @param {number} [season]
 */
const nameGameQuery = (id, season = 2026) =>
  new URLSearchParams({ id, ...TEAMS[id], season: String(season) });

/**
 * ESPN's scoreboards and summaries of the finals, with each summary as `changeSummary` leaves it.
 * @param {(summary: any) => any} [changeSummary]
 * @returns {[string, any][]}
 */
const listEspnAnswers = (changeSummary = (summary) => summary) =>
  Object.values(ESPN.games).flatMap(({ game, eventId, scoreboard, summary }) => [
    [nameScoreboardRequest(game.start), scoreboard],
    [nameSummaryRequest(eventId), changeSummary(structuredClone(summary))],
  ]);

/**
 * Answers the league's feeds from the fixture, and ESPN's with any answers given, recording each
 * read, with any feed refused.
 * @param {{ refuse?: Record<string, number | "page" | "empty">, espn?: [string, any][] }} [options] a refused feed's status, by URL
 */
function createLeague({ refuse = {}, espn = [] } = {}) {
  const answers = new Map([
    ...Object.entries(GAMES.boxScores).map(
      ([id, box]) => /** @type {[string, any]} */ ([nameBoxScoreRequest(id), box]),
    ),
    [REQUESTS.schedule, GAMES.preview.schedule],
    ...espn,
  ]);
  const reads = [];
  const fetchImpl = async (url, init) => {
    reads.push({ url, init });
    if (refuse[url] === "page") return new Response("<!DOCTYPE html><html></html>");
    if (refuse[url] === "empty") return new Response(JSON.stringify({ meta: { code: 200 } }));
    if (refuse[url]) return new Response("<Error/>", { status: refuse[url] });
    if (!answers.has(url)) return new Response("<Error/>", { status: 403 });
    return new Response(JSON.stringify(answers.get(url)));
  };
  return { reads, fetchImpl };
}

/**
 * The fixture's games as the store keeps them in a season's schedule, with their stored facts.
 * @param {number} season
 * @param {{ isCupFinal?: boolean }} [facts]
 */
const listStoredGames = (season, { isCupFinal = false } = {}) =>
  Object.entries(TEAMS).map(([id, { away, home, start }]) => ({
    id,
    season,
    isCupFinal,
    start,
    away: { team: away },
    home: { team: home },
  }));

/**
 * A store that keeps the fixture's games in one season's schedule, and every other document as
 * `readOther` reads it.
 * @param {number} season
 * @param {(key: string) => Promise<any>} [readOther]
 * @param {{ isCupFinal?: boolean }} [facts]
 */
const keepSchedule =
  (season, readOther = async () => null, facts = {}) =>
  async (/** @type {string} */ key) =>
    key === nameSchedulePath(season)
      ? { year: season, games: listStoredGames(season, facts) }
      : readOther(key);

const askBoxScore = (server, query, readDoc = keepSchedule(2026)) =>
  server.serveBoxScore(new URL(`https://app.example/k3y/box-score?${query}`), readDoc);
const askPreview = (server, query) =>
  server.servePreview(new URL(`https://app.example/k3y/preview?${query}`), async () => null);

test("a box score gives each team's points by quarter, its stats, and the players who got in", () => {
  const box = describeBoxScore(GAMES.boxScores[ACES_AT_FEVER], LEAGUE_STORE_IDS);

  assert.equal(box.state, "final");
  assert.deepEqual(
    [box.away.team, box.away.score, box.home.team, box.home.score],
    ["LVA", 89, "IND", 99],
  );
  assert.deepEqual(box.home.periods, [18, 30, 24, 27]);
  assert.deepEqual(box.home.stats.fieldGoals, [37, 71]);
  assert.deepEqual(box.home.stats.threePointers, [8, 21]);
  assert.equal(box.home.stats.paintPoints, 58);
  const roster = GAMES.boxScores[ACES_AT_FEVER].game.homeTeam.players;
  const played = roster.filter((player) => player.played === "1");
  assert.ok(played.length < roster.length);
  assert.equal(box.home.players.length, played.length);
  const hull = box.home.players.find((player) => player.lastName === "Hull");
  assert.deepEqual(hull, {
    id: "1631086",
    firstName: "Lexie",
    lastName: "Hull",
    minutes: 26,
    points: 4,
    rebounds: 7,
    assists: 1,
    fouls: 3,
  });
});

test("a box score whose league read names a player by an id that isn't a positive number fails, as the league's other reads do", async () => {
  for (const personId of [0, "0001"]) {
    const answer = structuredClone(GAMES.boxScores[ACES_AT_FEVER]);
    answer.game.homeTeam.players.find((player) => player.played === "1").personId = personId;
    const readBoxScore = createBoxScoreReader({
      recordIds: LEAGUE_RECORD_IDS,
      fetchImpl: async () => new Response(JSON.stringify(answer)),
    });
    const game = { id: ACES_AT_FEVER, ...TEAMS[ACES_AT_FEVER], season: 2026, isCupFinal: false };

    await assert.rejects(
      readBoxScore(
        /** @type {any} */ (game),
        async () => null,
        async () => null,
      ),
      /Invalid sports data/,
      String(personId),
    );
  }
});

test("a box score keeps a fifth period for overtime", () => {
  const box = describeBoxScore(GAMES.boxScores[VALKYRIES_AT_WINGS], LEAGUE_STORE_IDS);
  assert.deepEqual(box.away.periods, [26, 19, 29, 19, 7]);
  assert.equal(box.period, 5);
});

test("the box score route reads the league's CDN as its own site would, briefly cached", async () => {
  const league = createLeague();
  const server = createBoxScoreServer({
    recordIds: LEAGUE_RECORD_IDS,
    fetchImpl: league.fetchImpl,
  });

  const response = await askBoxScore(server, nameGameQuery(ACES_AT_FEVER));

  assert.equal(response.status, 200);
  assert.equal((await response.json()).home.team, "IND");
  const [{ url, init }] = league.reads;
  assert.equal(url, nameBoxScoreRequest(ACES_AT_FEVER));
  assert.equal(init.headers.referer, "https://www.wnba.com/");
  assert.equal(init.cf.cacheTtl, 5);
});

/**
 * A store that keeps one game's details.
 * @param {string} id
 * @param {any} details
 */
const keepDetails = (id, details) =>
  keepSchedule(2026, async (/** @type {string} */ key) => (key === `games/${id}` ? details : null));

test("a finished game's box score comes from the store, and from the league while the store keeps none or the game isn't over", async () => {
  const league = createLeague();
  const server = createBoxScoreServer({
    recordIds: LEAGUE_RECORD_IDS,
    fetchImpl: league.fetchImpl,
  });
  const fromLeague = await (await askBoxScore(server, nameGameQuery(ACES_AT_FEVER))).json();
  const askWithKept = async (/** @type {any} */ boxScore) =>
    (
      await server.serveBoxScore(
        new URL(`https://app.example/k3y/box-score?${nameGameQuery(ACES_AT_FEVER)}`),
        keepDetails(ACES_AT_FEVER, { boxScore, lead: null }),
      )
    ).json();
  league.reads.length = 0;

  assert.deepEqual(await askWithKept(fromLeague), fromLeague);
  assert.equal(league.reads.length, 0);

  assert.deepEqual(await askWithKept({ ...fromLeague, state: "live" }), fromLeague);
  assert.deepEqual(await askWithKept(null), fromLeague);
  assert.equal(league.reads.length, 2);
});

test("a live game's box score is read from the league every time", async () => {
  const live = structuredClone(GAMES.boxScores[VALKYRIES_AT_WINGS]);
  live.game.gameStatus = 2;
  let liveReads = 0;
  const liveServer = createBoxScoreServer({
    recordIds: LEAGUE_RECORD_IDS,
    fetchImpl: async () => {
      liveReads += 1;
      return new Response(JSON.stringify(live));
    },
  });
  await askBoxScore(liveServer, nameGameQuery(VALKYRIES_AT_WINGS));
  await askBoxScore(liveServer, nameGameQuery(VALKYRIES_AT_WINGS));
  assert.equal(liveReads, 2);
});

test("a store that can't be read stops before reading the league", async () => {
  const league = createLeague();
  const server = createBoxScoreServer({
    recordIds: LEAGUE_RECORD_IDS,
    fetchImpl: league.fetchImpl,
  });
  const response = await server.serveBoxScore(
    new URL(`https://app.example/k3y/box-score?${nameGameQuery(ACES_AT_FEVER)}`),
    async () => {
      throw new Error("The store answered 500");
    },
  );
  assert.equal(response.status, 502);
  assert.equal(league.reads.length, 0);
});

/**
 * A store that keeps the season's list of players.
 * @param {string} key
 */
const keepPlayerIndex = keepSchedule(2026, async (key) =>
  key === namePlayerIndexKey(2026) ? readPlayerIndex() : null,
);

/**
 * The query for a refused box score, naming a season or, with none, leaving it out.
 * @param {number | null} named
 */
const nameStandInQuery = (named) => {
  const query = nameGameQuery(VALKYRIES_AT_WINGS, named ?? undefined);
  if (named == null) query.delete("season");
  return query;
};

/** @param {any} box */
const listBoxIds = (box) =>
  [...box.away.players, ...box.home.players].map((player) => player.id).sort();

/**
 * A store that keeps the game in one season and the list of players under another.
 * @param {number} kept the season the store keeps its list of players under
 * @param {number} stored the season the store keeps the game in
 */
const keepPlayerIndexOf = (kept, stored) =>
  keepSchedule(stored, async (key) =>
    key === namePlayerIndexKey(kept) ? readPlayerIndex() : null,
  );

/**
 * The league's ids for the players ESPN's stand-in for a refused box score names, read with the
 * store's list of players kept under one season.
 * @param {number} kept the season the store keeps the list under
 * @param {number} named the season the read names, which the store keeps the game in
 */
async function listStandInIds(kept, named) {
  const league = createLeague({
    refuse: { [nameBoxScoreRequest(VALKYRIES_AT_WINGS)]: 403 },
    espn: listEspnAnswers(),
  });
  const server = createBoxScoreServer({
    recordIds: LEAGUE_RECORD_IDS,
    fetchImpl: league.fetchImpl,
  });
  const response = await server.serveBoxScore(
    new URL(`https://app.example/k3y/box-score?${nameStandInQuery(named)}`),
    keepPlayerIndexOf(kept, named),
  );
  return listBoxIds(await response.json());
}

/**
 * The same ids, read through the store's detail read, as a page's request reaches it.
 * @param {number} kept
 * @param {number} named
 */
async function listStoredStandInIds(kept, named) {
  const league = createLeague({
    refuse: { [nameBoxScoreRequest(VALKYRIES_AT_WINGS)]: 403 },
    espn: listEspnAnswers(),
  });
  const saved = new Map();
  const readKept = keepPlayerIndexOf(kept, named);
  const docs = {
    read: async (key) => saved.get(key) ?? (await readKept(key)),
    update: async (key, change) => saved.set(key, change(saved.get(key) ?? null)),
  };
  const readDetail = createReadDetail(
    /** @type {any} */ ({
      docs,
      fetchImpl: league.fetchImpl,
      now: () => NOW,
      storage: new Map(),
      recordIds: LEAGUE_RECORD_IDS,
      countLeagueRead: async () => {},
    }),
  );
  const response = await readDetail(
    new URL(`https://app.example/box-score?${nameStandInQuery(named)}`),
  );
  return listBoxIds(await response.json());
}

test("while the league refuses a game's box score, it comes from ESPN's, with the store's id for each player the season's list names", async () => {
  const url = nameBoxScoreRequest(VALKYRIES_AT_WINGS);
  const fromLeague = describeBoxScore(GAMES.boxScores[VALKYRIES_AT_WINGS], LEAGUE_STORE_IDS);
  const leagueIds = listBoxIds(fromLeague);
  for (const refusal of /** @type {(number | "page" | "empty")[]} */ ([
    403,
    503,
    "page",
    "empty",
  ])) {
    const league = createLeague({ refuse: { [url]: refusal }, espn: listEspnAnswers() });
    const server = createBoxScoreServer({
      recordIds: LEAGUE_RECORD_IDS,
      fetchImpl: league.fetchImpl,
    });

    const response = await server.serveBoxScore(
      new URL(`https://app.example/k3y/box-score?${nameGameQuery(VALKYRIES_AT_WINGS)}`),
      keepPlayerIndex,
    );

    assert.equal(response.status, 200, String(refusal));
    const box = await response.json();
    assert.deepEqual(
      [box.id, box.state, box.away.score, box.home.score, box.away.periods],
      [
        VALKYRIES_AT_WINGS,
        "final",
        fromLeague.away.score,
        fromLeague.home.score,
        fromLeague.away.periods,
      ],
    );
    assert.deepEqual(listBoxIds(box), leagueIds);
  }
});

test("ESPN's stand-in finds the store's ids in the list of players of the season the store keeps the game in, whatever the game's id says", async () => {
  const leagueIds = listBoxIds(
    describeBoxScore(GAMES.boxScores[VALKYRIES_AT_WINGS], LEAGUE_STORE_IDS),
  );
  assert.deepEqual(await listStandInIds(2025, 2025), leagueIds);
  assert.notDeepEqual(await listStandInIds(2026, 2025), leagueIds);
  assert.deepEqual(await listStoredStandInIds(2025, 2025), leagueIds);
});

test("a box score read that names no season finds the game in the store's current season, whatever the calendar's year", async () => {
  const leagueIds = listBoxIds(
    describeBoxScore(GAMES.boxScores[VALKYRIES_AT_WINGS], LEAGUE_STORE_IDS),
  );
  const league = createLeague({
    refuse: { [nameBoxScoreRequest(VALKYRIES_AT_WINGS)]: 403 },
    espn: listEspnAnswers(),
  });
  const server = createBoxScoreServer({
    recordIds: LEAGUE_RECORD_IDS,
    fetchImpl: league.fetchImpl,
  });
  const readKept = keepPlayerIndexOf(2025, 2025);
  /** @param {number | null} current */
  const keepCurrent = (current) => async (/** @type {string} */ key) =>
    key === "live/current" ? current && { season: current } : readKept(key);

  const found = await askBoxScore(server, nameStandInQuery(null), keepCurrent(2025));
  assert.deepEqual(listBoxIds(await found.json()), leagueIds);
  for (const current of [2026, 2027, null]) {
    const response = await askBoxScore(server, nameStandInQuery(null), keepCurrent(current));
    await assertErrorAnswer(response, 404, "not_found");
  }
});

test("ESPN's stand-in takes the game's Cup Final from the store, not from its id", async () => {
  const league = createLeague({
    refuse: { [nameBoxScoreRequest(VALKYRIES_AT_WINGS)]: 403 },
    espn: listEspnAnswers(),
  });
  const server = createBoxScoreServer({
    recordIds: LEAGUE_RECORD_IDS,
    fetchImpl: league.fetchImpl,
  });
  for (const isCupFinal of [true, false]) {
    const readDoc = keepSchedule(2026, keepPlayerIndex, { isCupFinal });
    const box = await (
      await askBoxScore(server, nameGameQuery(VALKYRIES_AT_WINGS), readDoc)
    ).json();
    assert.equal(box.isCupFinal, isCupFinal);
  }
});

test("the box score route finds the game in its season's schedule or record, and refuses one the store doesn't keep in that season before reading the league", async () => {
  const league = createLeague();
  const server = createBoxScoreServer({
    recordIds: LEAGUE_RECORD_IDS,
    fetchImpl: league.fetchImpl,
  });
  const aces = listStoredGames(2026).find((game) => game.id === ACES_AT_FEVER);
  /** @param {Record<string, any>} docs */
  const keepDocs = (docs) => async (/** @type {string} */ key) => docs[key] ?? null;

  for (const record of [{ games: [aces] }, { nearestGames: [aces] }]) {
    const response = await askBoxScore(
      server,
      nameGameQuery(ACES_AT_FEVER),
      keepDocs({ "seasons/2026": record }),
    );
    assert.equal(response.status, 200);
  }
  league.reads.length = 0;

  for (const readDoc of [keepSchedule(2025), keepDocs({})]) {
    const response = await askBoxScore(server, nameGameQuery(ACES_AT_FEVER), readDoc);
    await assertErrorAnswer(response, 404, "not_found");
  }
  assert.equal(league.reads.length, 0);
});

test("while the league refuses a game's box score, one ESPN hasn't started is a 404", async () => {
  const league = createLeague({
    refuse: { [nameBoxScoreRequest(ACES_AT_FEVER)]: 403 },
    espn: listEspnAnswers((summary) => {
      summary.header.competitions[0].status.type = { state: "pre", completed: false };
      return summary;
    }),
  });
  const response = await askBoxScore(
    createBoxScoreServer({ recordIds: LEAGUE_RECORD_IDS, fetchImpl: league.fetchImpl }),
    nameGameQuery(ACES_AT_FEVER),
  );
  await assertErrorAnswer(response, 404, "not_found");
});

test("a game without a box score yet is a 404, and a league that fails without ESPN's is a 502", async () => {
  const notStarted = await askBoxScore(
    createBoxScoreServer({ recordIds: LEAGUE_RECORD_IDS, fetchImpl: createLeague().fetchImpl }),
    nameGameQuery(NEXT_ACES_AT_FEVER),
  );
  assert.match(
    await assertErrorAnswer(notStarted, 404, "not_found"),
    /^Neither the WNBA nor ESPN has a box score for that game yet$/,
  );

  const url = nameBoxScoreRequest(ACES_AT_FEVER);
  for (const refusal of /** @type {(number | "page" | "empty")[]} */ ([503, "page", "empty"])) {
    const league = createLeague({ refuse: { [url]: refusal } });
    const response = await askBoxScore(
      createBoxScoreServer({ recordIds: LEAGUE_RECORD_IDS, fetchImpl: league.fetchImpl }),
      nameGameQuery(ACES_AT_FEVER),
    );
    assert.match(
      await assertErrorAnswer(response, 502, "upstream_error"),
      /^Couldn't read the WNBA or ESPN: /,
    );
  }
});

test("a box score read that doesn't name a game by its id, teams, and start, or names no real season, is refused before reading the league", async () => {
  const league = createLeague();
  const server = createBoxScoreServer({
    recordIds: LEAGUE_RECORD_IDS,
    fetchImpl: league.fetchImpl,
  });
  const game = Object.fromEntries(nameGameQuery(ACES_AT_FEVER));
  const queries = [
    {},
    ...["", "../../x", "10426 00122", "1".repeat(65)].map((id) => ({ ...game, id })),
    ...["away", "home", "start"].map((field) => ({ ...game, [field]: "" })),
    { ...game, away: "XYZ" },
    { ...game, home: game.away },
    { ...game, start: "tonight" },
    ...["", "2026.5", "1900"].map((season) => ({ ...game, season })),
  ];
  for (const query of queries) {
    const response = await askBoxScore(server, new URLSearchParams(query));
    await assertErrorAnswer(response, 400, "invalid_argument");
  }
  assert.equal(league.reads.length, 0);
});

/** @param {any} schedule */
const listScheduleGames = (schedule) =>
  schedule.leagueSchedule.gameDates.flatMap((/** @type {any} */ day) => day.games);

/**
 * The schedule's game a meeting describes, by its start and teams.
 * @param {any[]} games
 * @param {any} meeting
 */
function findMeetingGame(games, meeting) {
  const found = games.filter(
    (game) =>
      (game.gameDateTimeUTC ?? game.gameTimeUTC) === meeting.start &&
      game.awayTeam.teamTricode === meeting.away.team &&
      game.homeTeam.teamTricode === meeting.home.team,
  );
  assert.equal(found.length, 1);
  return found[0];
}

test("a preview names each meeting by its start and teams, never by the league's id for the game", () => {
  const preview = describePreview(GAMES.preview.schedule, {
    season: 2026,
    away: "IND",
    home: "LVA",
  });
  assert.ok(preview.meetings.length > 0);
  for (const meeting of preview.meetings) {
    assert.deepEqual(Object.keys(meeting).sort(), ["away", "home", "start"]);
  }
});

test("a preview lists the teams' finished regular-season meetings, as the schedule lists them, without the playoffs", () => {
  const preview = describePreview(GAMES.preview.schedule, {
    season: 2026,
    away: "IND",
    home: "LVA",
  });

  const games = listScheduleGames(GAMES.preview.schedule);
  assert.deepEqual(
    preview.meetings.map((meeting) => [
      findMeetingGame(games, meeting).gameId.slice(0, 3),
      `${meeting.away.team} ${meeting.away.score}`,
      `${meeting.home.team} ${meeting.home.score}`,
    ]),
    [
      ["102", "IND 84", "LVA 68"],
      ["102", "IND 109", "LVA 75"],
      ["102", "LVA 86", "IND 84"],
    ],
  );
  const playedInPlayoffs = (game) =>
    game.gameId.startsWith("104") &&
    game.gameStatus === 3 &&
    [game.awayTeam.teamTricode, game.homeTeam.teamTricode].sort().join() === "IND,LVA";
  assert.equal(games.filter(playedInPlayoffs).length, 2);
});

test("a preview leaves out the preseason, games not yet played, and another season's schedule", () => {
  const schedule = structuredClone(GAMES.preview.schedule);
  const games = listScheduleGames(schedule);
  const meetingIds = describePreview(schedule, {
    season: 2026,
    away: "DAL",
    home: "GSV",
  }).meetings.map((meeting) => findMeetingGame(games, meeting).gameId);
  assert.ok(meetingIds.length > 0);
  assert.ok(meetingIds.every((id) => !id.startsWith("101")));
  assert.ok(!meetingIds.includes("1042600113"));
  assert.ok(games.some((game) => game.gameId === "1042600113" && game.gameStatus === 1));

  schedule.leagueSchedule.seasonYear = "2025";
  const lastSeason = describePreview(schedule, { season: 2026, away: "DAL", home: "GSV" });
  assert.equal(lastSeason.meetings, null);
});

test("the preview route reads only the schedule, outside Cloudflare's edge, for the two teams", async () => {
  const league = createLeague();
  const server = createPreviewServer({ fetchImpl: league.fetchImpl, now: () => NOW });

  const response = await askPreview(server, "season=2026&away=IND&home=LVA");

  assert.equal(response.status, 200);
  const preview = await response.json();
  assert.deepEqual([preview.season, preview.away, preview.home], [2026, "IND", "LVA"]);
  assert.equal(preview.meetings.length, 3);
  assert.deepEqual(
    league.reads.map((read) => read.url),
    [REQUESTS.schedule],
  );
  assert.equal(league.reads[0].init.cf, undefined);
  assert.equal(league.reads[0].init.headers["accept-encoding"], "gzip");
});

test("the preview route keeps the schedule it checked for an hour, and never a refusal", async () => {
  let time = NOW;
  const refuse = { [REQUESTS.schedule]: /** @type {"page"} */ ("page") };
  const league = createLeague({ refuse });
  const server = createPreviewServer({ fetchImpl: league.fetchImpl, now: () => time });
  const countReads = () => league.reads.filter((read) => read.url === REQUESTS.schedule).length;

  assert.equal((await askPreview(server, "season=2026&away=IND&home=LVA")).status, 502);
  delete refuse[REQUESTS.schedule];
  await askPreview(server, "season=2026&away=IND&home=LVA");
  assert.equal(countReads(), 2);

  time += 59 * 60 * 1000;
  await askPreview(server, "season=2026&away=ATL&home=NYL");
  assert.equal(countReads(), 2);
  time += 2 * 60 * 1000;
  await askPreview(server, "season=2026&away=IND&home=LVA");
  assert.equal(countReads(), 3);
});

test("a preview whose schedule didn't answer is a 502", async () => {
  const server = createPreviewServer({
    fetchImpl: createLeague({ refuse: { [REQUESTS.schedule]: 503 } }).fetchImpl,
    now: () => NOW,
  });
  const response = await askPreview(server, "season=2026&away=IND&home=LVA");
  assert.match(
    await assertErrorAnswer(response, 502, "upstream_error"),
    /^Couldn't read the WNBA: /,
  );
});

test("a preview needs two different teams and a season, and is refused before reading otherwise", async () => {
  const league = createLeague();
  const server = createPreviewServer({ fetchImpl: league.fetchImpl, now: () => NOW });
  for (const query of [
    "away=IND",
    "away=IND&home=IND",
    "away=IND&home=XYZ",
    "away=IND&home=LVA&season=x",
  ]) {
    await assertErrorAnswer(await askPreview(server, query), 400, "invalid_argument");
  }
  assert.equal(league.reads.length, 0);
});

/**
 * @param {string} id
 * @param {string} state
 * @param {string | null} away
 * @param {string | null} home
 */
const createGame = (id, state, away, home) => ({
  id,
  state,
  away: { team: away },
  home: { team: home },
});

test("each upcoming game's meetings are kept once for its two teams, whichever is home", () => {
  const games = [
    createGame("1042600123", "pre", "IND", "LVA"),
    createGame("1042600124", "pre", "LVA", "IND"),
    createGame("1042600201", "pre", "NYL", null),
    createGame("1042600131", "final", "WAS", "ATL"),
  ];

  const pairs = listUpcomingMeetings(GAMES.preview.schedule, { season: 2026, games });

  assert.deepEqual(pairs, [
    {
      season: 2026,
      teams: ["IND", "LVA"],
      meetings: describePreview(GAMES.preview.schedule, { season: 2026, away: "IND", home: "LVA" })
        .meetings,
    },
  ]);
  assert.equal(nameMeetingsKey(2026, ["LVA", "IND"]), "meetings/2026-IND-LVA");
  assert.deepEqual(listUpcomingMeetings(null, { season: 2026, games }), []);
  assert.deepEqual(listUpcomingMeetings(GAMES.preview.schedule, { season: 2025, games }), []);
});

test("a preview from the store is the one the schedule makes, either team at home, read without the league", async () => {
  const [pair] = listUpcomingMeetings(GAMES.preview.schedule, {
    season: 2026,
    games: [createGame("1042600123", "pre", "IND", "LVA")],
  });
  const readDoc = async (/** @type {string} */ key) =>
    key === nameMeetingsKey(2026, pair.teams) ? pair : null;

  for (const query of ["season=2026&away=IND&home=LVA", "season=2026&away=LVA&home=IND"]) {
    const league = createLeague();
    const server = createPreviewServer({ fetchImpl: league.fetchImpl, now: () => NOW });
    const fromStore = await server.servePreview(
      new URL(`https://app.example/k3y/preview?${query}`),
      readDoc,
    );
    assert.equal(league.reads.length, 0);
    const fromLeague = await askPreview(server, query);
    assert.deepEqual(await fromStore.json(), await fromLeague.json());
  }
});

test("a preview from meetings kept with the league's ids serves them without the ids", async () => {
  const [pair] = listUpcomingMeetings(GAMES.preview.schedule, {
    season: 2026,
    games: [createGame("1042600123", "pre", "IND", "LVA")],
  });
  const kept = {
    ...pair,
    meetings: pair.meetings.map((meeting, index) => ({ ...meeting, id: `10226001${index}` })),
  };
  const server = createPreviewServer({ fetchImpl: createLeague().fetchImpl, now: () => NOW });
  const response = await server.servePreview(
    new URL("https://app.example/k3y/preview?season=2026&away=IND&home=LVA"),
    async () => kept,
  );
  assert.deepEqual((await response.json()).meetings, pair.meetings);
});

test("a missing preview is read through the adapter, and failed storage stops the read", async () => {
  const league = createLeague();
  const server = createPreviewServer({ fetchImpl: league.fetchImpl, now: () => NOW });
  const url = new URL("https://app.example/k3y/preview?season=2026&away=IND&home=LVA");
  const response = await server.servePreview(url, async () => null);
  assert.equal((await response.json()).meetings.length, 3);
  assert.deepEqual(
    league.reads.map((read) => read.url),
    [REQUESTS.schedule],
  );
  await assert.rejects(
    server.servePreview(url, async () => {
      throw new Error("Storage unavailable");
    }),
    /Storage unavailable/,
  );
  assert.equal(league.reads.length, 1);
});

// The ID the ledger mints for Aces at Fever once the store names its games by minted IDs.
const MINTED_ACES_AT_FEVER = "g_5f2a9c41d07e";

/**
 * The ids a store naming its records by minted IDs reads by, its ledger naming each game by one with
 * a vendor's ID kept as one more, and the ledger.
 * @param {{ game: string, vendor: string, vendorId: string, internalId: string }[]} names each
 *   fixture game, by the league's ID, and how a vendor names it
 */
async function mintGameIds(names) {
  const { ctx } = createDurableObjectContext();
  const identities = createIdentityDocuments(ctx.storage, identityPolicy);
  await identities.lookup.save(
    names.map(({ game, vendor, vendorId, internalId }) => {
      const { away, home, start } = TEAMS[game];
      return {
        type: "game",
        vendor,
        vendorId,
        internalId,
        facts: { id: internalId, away, home, start, season: 2026, isCupFinal: false },
        evidence: { method: "existing-id" },
      };
    }),
  );
  await ctx.storage.put(nameIdentityModeKey(identityPolicy.league), "internal");
  return { recordIds: identities.recordIds, lookup: identities.lookup };
}

/**
 * A store that keeps the season's schedule with one game under its minted ID, and every other
 * document as `readOther` reads it.
 * @param {string} vendorId
 * @param {string} internalId
 * @param {(key: string) => Promise<any>} [readOther]
 */
const keepMintedSchedule =
  (vendorId, internalId, readOther = async () => null) =>
  async (/** @type {string} */ key) =>
    key === nameSchedulePath(2026)
      ? {
          year: 2026,
          games: listStoredGames(2026).map((game) =>
            game.id === vendorId ? { ...game, id: internalId } : game,
          ),
        }
      : readOther(key);

/**
 * A game sheet's query for a game the store keeps under its minted ID.
 * @param {string} vendorId
 * @param {string} internalId
 */
const nameMintedQuery = (vendorId, internalId) => {
  const query = nameGameQuery(vendorId);
  query.set("id", internalId);
  return query;
};

test("an old link's league ID opens the game the store keeps under its minted ID, without reading the league", async () => {
  const { recordIds } = await mintGameIds([
    {
      game: ACES_AT_FEVER,
      vendor: "wnba",
      vendorId: ACES_AT_FEVER,
      internalId: MINTED_ACES_AT_FEVER,
    },
  ]);
  const kept = {
    ...describeBoxScore(GAMES.boxScores[ACES_AT_FEVER], LEAGUE_STORE_IDS),
    id: MINTED_ACES_AT_FEVER,
  };
  const saved = new Map([[`games/${MINTED_ACES_AT_FEVER}`, { boxScore: kept, lead: null }]]);
  const readOther = async (/** @type {string} */ key) => saved.get(key) ?? null;
  const docs = {
    read: keepMintedSchedule(ACES_AT_FEVER, MINTED_ACES_AT_FEVER, readOther),
    update: async (key, change) => saved.set(key, change(saved.get(key) ?? null)),
  };
  const league = createLeague();
  const readDetail = createReadDetail(
    /** @type {any} */ ({
      docs,
      fetchImpl: league.fetchImpl,
      now: () => NOW,
      storage: createJobStorage(),
      recordIds,
      countLeagueRead: async () => {},
    }),
  );

  const response = await readDetail(
    new URL(`https://app.example/box-score?${nameGameQuery(ACES_AT_FEVER)}`),
  );

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), kept);
  assert.equal(league.reads.length, 0);
});

// A'ja Wilson, by the league's ID and the one the ledger mints for her.
const WILSON = "1628932";
const MINTED_WILSON = "p_7d14b2e9c650";

/**
 * A side of a box score with each player it names by the store's minted ID named by the
 * league's, from the ledger.
 * @param {any} side
 * @param {import("../../../shared/worker/identity.js").RecordIds} recordIds
 */
async function nameLeaguePlayers(side, recordIds) {
  const players = await Promise.all(
    side.players.map(async (/** @type {any} */ player) => {
      assert.ok(isMintedId("player", player.id), player.id);
      return { ...player, id: await recordIds.nameLeagueId("player", player.id) };
    }),
  );
  return { ...side, players };
}

test("a game asked by its minted ID reads the league by the league's own ID, naming each player by the ledger's ID for her", async () => {
  const { recordIds, lookup } = await mintGameIds([
    {
      game: ACES_AT_FEVER,
      vendor: "wnba",
      vendorId: ACES_AT_FEVER,
      internalId: MINTED_ACES_AT_FEVER,
    },
  ]);
  await lookup.save([
    {
      type: "player",
      vendor: "wnba",
      vendorId: WILSON,
      internalId: MINTED_WILSON,
      facts: { id: MINTED_WILSON, firstName: "A'ja", lastName: "Wilson", team: "LVA" },
      evidence: { method: "existing-id" },
    },
  ]);
  const league = createLeague();
  const query = nameMintedQuery(ACES_AT_FEVER, MINTED_ACES_AT_FEVER);
  const readBoxScore = async () => {
    const response = await createBoxScoreServer({
      recordIds,
      fetchImpl: league.fetchImpl,
    }).serveBoxScore(
      new URL(`https://app.example/k3y/box-score?${query}`),
      keepMintedSchedule(ACES_AT_FEVER, MINTED_ACES_AT_FEVER),
    );
    assert.equal(response.status, 200);
    return response.json();
  };

  const box = await readBoxScore();
  const fromLeague = describeBoxScore(GAMES.boxScores[ACES_AT_FEVER], LEAGUE_STORE_IDS);
  assert.equal(box.id, MINTED_ACES_AT_FEVER);
  assert.equal(
    box.away.players.find((/** @type {any} */ player) => player.lastName === "Wilson").id,
    MINTED_WILSON,
  );
  assert.deepEqual(
    [await nameLeaguePlayers(box.away, recordIds), await nameLeaguePlayers(box.home, recordIds)],
    [fromLeague.away, fromLeague.home],
  );
  assert.deepEqual(await readBoxScore(), box);
  assert.deepEqual(
    league.reads.map((read) => read.url),
    [nameBoxScoreRequest(ACES_AT_FEVER), nameBoxScoreRequest(ACES_AT_FEVER)],
  );
});

test("a game the league doesn't name never asks the league, and comes from ESPN", async () => {
  const minted = "g_93b0e6a1c2f4";
  const { recordIds } = await mintGameIds([
    {
      game: VALKYRIES_AT_WINGS,
      vendor: "espn",
      vendorId: ESPN.games[VALKYRIES_AT_WINGS].eventId,
      internalId: minted,
    },
  ]);
  const league = createLeague({ espn: listEspnAnswers() });
  const server = createBoxScoreServer({ recordIds, fetchImpl: league.fetchImpl });

  const response = await server.serveBoxScore(
    new URL(`https://app.example/k3y/box-score?${nameMintedQuery(VALKYRIES_AT_WINGS, minted)}`),
    keepMintedSchedule(VALKYRIES_AT_WINGS, minted, async (key) =>
      key === namePlayerIndexKey(2026) ? readPlayerIndex() : null,
    ),
  );

  assert.equal(response.status, 200);
  const box = await response.json();
  const fromLeague = describeBoxScore(GAMES.boxScores[VALKYRIES_AT_WINGS], LEAGUE_STORE_IDS);
  assert.deepEqual(
    [box.away.score, box.home.score, box.away.periods],
    [fromLeague.away.score, fromLeague.home.score, fromLeague.away.periods],
  );
  const leagueHost = new URL(nameBoxScoreRequest(VALKYRIES_AT_WINGS)).origin;
  assert.ok(league.reads.every(({ url }) => !url.startsWith(leagueHost)));
});

test("a game the league doesn't name has no box score until ESPN starts it", async () => {
  const minted = "g_93b0e6a1c2f4";
  const { recordIds } = await mintGameIds([
    {
      game: VALKYRIES_AT_WINGS,
      vendor: "espn",
      vendorId: ESPN.games[VALKYRIES_AT_WINGS].eventId,
      internalId: minted,
    },
  ]);
  const league = createLeague({
    espn: listEspnAnswers((summary) => {
      summary.header.competitions[0].status.type = { state: "pre", completed: false };
      return summary;
    }),
  });
  const response = await createBoxScoreServer({
    recordIds,
    fetchImpl: league.fetchImpl,
  }).serveBoxScore(
    new URL(`https://app.example/k3y/box-score?${nameMintedQuery(VALKYRIES_AT_WINGS, minted)}`),
    keepMintedSchedule(VALKYRIES_AT_WINGS, minted),
  );
  await assertErrorAnswer(response, 404, "not_found");
});
