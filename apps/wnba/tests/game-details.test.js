import { LEAGUE_RECORD_IDS, nameIdentityModeKey } from "../../../shared/worker/identity.js";
import test from "node:test";
import assert from "node:assert/strict";
import { createBoxScoreServer } from "../worker/src/box-score.js";
import { createReadDetail } from "../worker/src/detail-reads.js";
import { listBoxScorePlayers } from "../worker/src/adapters/espn-box-score.js";
import {
  createEspnGameReader,
  nameScoreboardRequest,
  nameSummaryRequest,
} from "../worker/src/adapters/lead.js";
import { createPreviewServer } from "../worker/src/preview.js";
import {
  describePreview,
  listUpcomingMeetings,
  nameMeetingsKey,
} from "../worker/src/adapters/preview.js";
import { assertErrorAnswer } from "../../../tests/error-answer.js";
import { nameSchedulePath, nameSeasonPath } from "../../../shared/page/store-path.js";
import { identityPolicy } from "../worker/src/identity-policy.js";
import { createLedger, saveGameAssociations } from "./game-ledger.js";
import { createJobStorage } from "../../../tests/job-context.js";
import { ESPN_BOX_SCORES } from "./espn-box-score-fixtures.js";

const NOW = Date.parse("2026-10-01T12:00:00Z");
const ACES_AT_FEVER = "1042600122";
const VALKYRIES_AT_WINGS = "1042600112";
// Aces at Fever, Game 3, which hadn't started.
const NEXT_ACES_AT_FEVER = "1042600123";
/** @type {Record<string, { away: string, home: string, start: string }>} */
const TEAMS = {
  [ACES_AT_FEVER]: ESPN_BOX_SCORES.games[ACES_AT_FEVER].game,
  [VALKYRIES_AT_WINGS]: ESPN_BOX_SCORES.games[VALKYRIES_AT_WINGS].game,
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
 * Answers ESPN's scoreboards and summaries of the finals from the fixture, each summary as
 * `changeSummary` leaves it, recording each read, with any URL refused with its status.
 * @param {{ changeSummary?: (summary: any) => any, refuse?: Record<string, number> }} [options]
 */
function createEspn({ changeSummary = (summary) => summary, refuse = {} } = {}) {
  const answers = new Map(
    Object.values(ESPN_BOX_SCORES.games).flatMap(({ game, eventId, scoreboard, summary }) => [
      [nameScoreboardRequest(game.start), scoreboard],
      [nameSummaryRequest(eventId), changeSummary(structuredClone(summary))],
    ]),
  );
  /** @type {string[]} */
  const reads = [];
  const fetchImpl = async (/** @type {string} */ url) => {
    reads.push(url);
    if (refuse[url]) return new Response("<Error/>", { status: refuse[url] });
    if (!answers.has(url)) return new Response("<Error/>", { status: 404 });
    return new Response(JSON.stringify(answers.get(url)));
  };
  return { reads, fetchImpl, espnGames: createEspnGameReader({ fetchImpl }) };
}

/**
 * The store's ids as `LEAGUE_RECORD_IDS` names them, recording each batch of players it's asked to
 * name.
 */
function createRecordingIds() {
  /** @type {{ vendorId: string, facts?: object }[][]} */
  const batches = [];
  /** @type {import("../../../shared/worker/identity.js").RecordIds} */
  const recordIds = {
    ...LEAGUE_RECORD_IDS,
    nameStoreIds: async (type, records) => {
      batches.push(records);
      return new Map(records.map(({ vendorId }) => [vendorId, vendorId]));
    },
  };
  return { batches, recordIds };
}

/**
 * The fixture's games as the store keeps them in a season's schedule, with their stored facts.
 * @param {number} season
 * @param {{ isCupFinal?: boolean, round?: number }} [facts]
 */
const listStoredGames = (season, facts = {}) =>
  Object.entries(TEAMS).map(([id, { away, home, start }]) => ({
    id,
    season,
    isCupFinal: false,
    ...facts,
    start,
    away: { team: away },
    home: { team: home },
  }));

/**
 * A store that keeps the fixture's games in one season's schedule, and every other document as
 * `readOther` reads it.
 * @param {number} season
 * @param {(key: string) => Promise<any>} [readOther]
 * @param {{ isCupFinal?: boolean, round?: number }} [facts]
 */
const keepSchedule =
  (season, readOther = async () => null, facts = {}) =>
  async (/** @type {string} */ key) =>
    key === nameSchedulePath(season)
      ? { year: season, games: listStoredGames(season, facts) }
      : readOther(key);

/**
 * @param {ReturnType<typeof createBoxScoreServer>} server
 * @param {URLSearchParams | string} query
 * @param {(key: string) => Promise<any>} [readDoc]
 */
const askBoxScore = (server, query, readDoc = keepSchedule(2026)) =>
  server.serveBoxScore(new URL(`https://app.example/k3y/box-score?${query}`), readDoc);

/** @param {any} box */
const listPlayers = (box) => [...box.away.players, ...box.home.players];

test("the box score route reads ESPN's summary of the game, naming each player by the store's id for her ESPN id, with her name, team, number and the game's season", async () => {
  const espn = createEspn();
  const { batches, recordIds } = createRecordingIds();
  const server = createBoxScoreServer({ recordIds, espnGames: espn.espnGames });

  const response = await askBoxScore(server, nameGameQuery(VALKYRIES_AT_WINGS));

  assert.equal(response.status, 200);
  const box = await response.json();
  assert.deepEqual(
    [box.id, box.state, box.away.team, box.away.score, box.home.team, box.home.score],
    [VALKYRIES_AT_WINGS, "final", "GSV", 100, "DAL", 108],
  );
  const { summary, eventId, game } = ESPN_BOX_SCORES.games[VALKYRIES_AT_WINGS];
  assert.deepEqual(espn.reads, [nameScoreboardRequest(game.start), nameSummaryRequest(eventId)]);
  const players = listBoxScorePlayers(summary);
  assert.deepEqual(batches, [
    players.map(({ espnId, firstName, lastName, team, number }) => ({
      vendorId: espnId,
      facts: { firstName, lastName, season: 2026, team, number },
    })),
  ]);
  assert.deepEqual(
    listPlayers(box).map(({ id }) => id),
    players.map(({ espnId }) => espnId),
  );
});

// A'ja Wilson, by the league's ID, ESPN's, and the one the ledger minted for her.
const WILSON = { league: "1628932", espn: "3149391", minted: "p_7d14b2e9c650" };

test("a player ESPN names first takes the store's id the league's entry for her has, by her name, team and number", async () => {
  const ledger = createLedger();
  await ledger.lookup.save([
    {
      type: "player",
      vendor: "wnba",
      vendorId: WILSON.league,
      internalId: WILSON.minted,
      facts: { firstName: "A'ja", lastName: "Wilson", team: "LVA", number: "22", season: 2026 },
      evidence: { method: "existing-id" },
    },
  ]);
  await ledger.storage.put(nameIdentityModeKey(identityPolicy.league), "internal");
  const server = createBoxScoreServer({
    recordIds: ledger.recordIds,
    espnGames: createEspn().espnGames,
  });

  const box = await (await askBoxScore(server, nameGameQuery(ACES_AT_FEVER))).json();

  const players = listPlayers(box);
  assert.equal(players.find(({ lastName }) => lastName === "Wilson").id, WILSON.minted);
  assert.equal(new Set(players.map(({ id }) => id)).size, players.length);
  assert.ok(players.every(({ id }) => /^p_[0-9a-f]{12}$/.test(id)));
  assert.equal(await ledger.recordIds.resolve("player", WILSON.espn), WILSON.minted);
  assert.equal(await ledger.recordIds.resolve("player", WILSON.league), WILSON.minted);
  const again = await (await askBoxScore(server, nameGameQuery(ACES_AT_FEVER))).json();
  assert.deepEqual(listPlayers(again), players);
});

/**
 * A store that keeps one game's details.
 * @param {string} id
 * @param {any} details
 */
const keepDetails = (id, details) =>
  keepSchedule(2026, async (/** @type {string} */ key) => (key === `games/${id}` ? details : null));

test("a finished game's box score comes from the store, and from ESPN while the store keeps none or the game isn't over", async () => {
  const espn = createEspn();
  const server = createBoxScoreServer({
    recordIds: LEAGUE_RECORD_IDS,
    espnGames: espn.espnGames,
  });
  const fromEspn = await (await askBoxScore(server, nameGameQuery(ACES_AT_FEVER))).json();
  const askWithKept = async (/** @type {any} */ boxScore) =>
    (
      await askBoxScore(
        server,
        nameGameQuery(ACES_AT_FEVER),
        keepDetails(ACES_AT_FEVER, { boxScore, lead: null }),
      )
    ).json();
  const summaryUrl = nameSummaryRequest(ESPN_BOX_SCORES.games[ACES_AT_FEVER].eventId);
  const countSummaryReads = () => espn.reads.filter((url) => url === summaryUrl).length;

  assert.deepEqual(await askWithKept(fromEspn), fromEspn);
  assert.equal(countSummaryReads(), 1);

  assert.deepEqual(await askWithKept({ ...fromEspn, state: "live" }), fromEspn);
  assert.deepEqual(await askWithKept(null), fromEspn);
  assert.equal(countSummaryReads(), 3);
});

test("a live game's box score is read from ESPN every time", async () => {
  const espn = createEspn({
    changeSummary: (summary) => {
      summary.header.competitions[0].status.type = { state: "in", completed: false };
      return summary;
    },
  });
  const server = createBoxScoreServer({
    recordIds: LEAGUE_RECORD_IDS,
    espnGames: espn.espnGames,
  });
  for (let read = 0; read < 2; read += 1) {
    const box = await (await askBoxScore(server, nameGameQuery(VALKYRIES_AT_WINGS))).json();
    assert.equal(box.state, "live");
  }
  const summaryUrl = nameSummaryRequest(ESPN_BOX_SCORES.games[VALKYRIES_AT_WINGS].eventId);
  assert.equal(espn.reads.filter((url) => url === summaryUrl).length, 2);
});

test("a store that can't be read stops before reading ESPN", async () => {
  const espn = createEspn();
  const server = createBoxScoreServer({
    recordIds: LEAGUE_RECORD_IDS,
    espnGames: espn.espnGames,
  });
  const response = await askBoxScore(server, nameGameQuery(ACES_AT_FEVER), async () => {
    throw new Error("The store answered 500");
  });
  assert.equal(response.status, 502);
  assert.equal(espn.reads.length, 0);
});

test("a box score read that names no season finds the game in the store's current season, whatever the calendar's year, and names its players with that season", async () => {
  const espn = createEspn();
  const { batches, recordIds } = createRecordingIds();
  const server = createBoxScoreServer({ recordIds, espnGames: espn.espnGames });
  const readKept = keepSchedule(2025);
  /** @param {number | null} current */
  const keepCurrent = (current) => async (/** @type {string} */ key) =>
    key === "live/current" ? current && { season: current } : readKept(key);
  const query = nameGameQuery(VALKYRIES_AT_WINGS);
  query.delete("season");

  const found = await (await askBoxScore(server, query, keepCurrent(2025))).json();
  assert.equal(found.season, 2025);
  assert.ok(batches[0].every(({ facts }) => /** @type {any} */ (facts).season === 2025));
  for (const current of [2026, 2027, null]) {
    const response = await askBoxScore(server, query, keepCurrent(current));
    await assertErrorAnswer(response, 404, "not_found");
  }
});

test("a box score takes the game's season, Cup Final and round from the store, not from its id", async () => {
  const server = createBoxScoreServer({
    recordIds: LEAGUE_RECORD_IDS,
    espnGames: createEspn().espnGames,
  });
  for (const facts of [{ isCupFinal: true }, { isCupFinal: false, round: 3 }]) {
    const readDoc = keepSchedule(2025, async () => null, facts);
    const box = await (
      await askBoxScore(server, nameGameQuery(VALKYRIES_AT_WINGS, 2025), readDoc)
    ).json();
    assert.deepEqual(
      [box.season, box.isCupFinal, box.round],
      [2025, facts.isCupFinal, facts.round],
    );
  }
});

test("the box score route finds the game in its season's schedule or record, and refuses one the store doesn't keep in that season before reading ESPN", async () => {
  const espn = createEspn();
  const server = createBoxScoreServer({
    recordIds: LEAGUE_RECORD_IDS,
    espnGames: espn.espnGames,
  });
  const aces = listStoredGames(2026).find((game) => game.id === ACES_AT_FEVER);
  /** @param {Record<string, any>} docs */
  const keepDocs = (docs) => async (/** @type {string} */ key) => docs[key] ?? null;

  for (const record of [{ games: [aces] }, { nearestGames: [aces] }]) {
    const response = await askBoxScore(
      server,
      nameGameQuery(ACES_AT_FEVER),
      keepDocs({ [nameSeasonPath(2026)]: record }),
    );
    assert.equal(response.status, 200);
  }
  espn.reads.length = 0;

  for (const readDoc of [keepSchedule(2025), keepDocs({})]) {
    const response = await askBoxScore(server, nameGameQuery(ACES_AT_FEVER), readDoc);
    await assertErrorAnswer(response, 404, "not_found");
  }
  assert.equal(espn.reads.length, 0);
});

test("a game ESPN hasn't started, or doesn't list that day, has no box score yet, saying so of ESPN", async () => {
  const espn = createEspn({
    changeSummary: (summary) => {
      summary.header.competitions[0].status.type = { state: "pre", completed: false };
      return summary;
    },
  });
  const server = createBoxScoreServer({
    recordIds: LEAGUE_RECORD_IDS,
    espnGames: espn.espnGames,
  });
  for (const id of [ACES_AT_FEVER, NEXT_ACES_AT_FEVER]) {
    const response = await askBoxScore(server, nameGameQuery(id));
    assert.match(
      await assertErrorAnswer(response, 404, "not_found"),
      /^ESPN has no box score for that game yet$/,
      id,
    );
  }
});

test("a box score ESPN fails to answer is a 502 that names ESPN", async () => {
  const { eventId, game } = ESPN_BOX_SCORES.games[ACES_AT_FEVER];
  for (const url of [nameSummaryRequest(eventId), nameScoreboardRequest(game.start)]) {
    const espn = createEspn({ refuse: { [url]: 503 } });
    const response = await askBoxScore(
      createBoxScoreServer({ recordIds: LEAGUE_RECORD_IDS, espnGames: espn.espnGames }),
      nameGameQuery(ACES_AT_FEVER),
    );
    assert.match(
      await assertErrorAnswer(response, 502, "upstream_error"),
      /^Couldn't read ESPN: /,
      url,
    );
  }
});

test("a box score read that doesn't name a game by its id, teams, and start, or names no real season, is refused before reading ESPN", async () => {
  const espn = createEspn();
  const server = createBoxScoreServer({
    recordIds: LEAGUE_RECORD_IDS,
    espnGames: espn.espnGames,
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
  assert.equal(espn.reads.length, 0);
});

// The ID the ledger mints for Aces at Fever once the store names its games by minted IDs.
const MINTED_ACES_AT_FEVER = "g_5f2a9c41d07e";

/**
 * A ledger naming Aces at Fever by its minted ID, with the league's ID and ESPN's event for it, and
 * the store's ID mode switched to minted IDs.
 */
async function mintAcesAtFever() {
  const ledger = createLedger();
  const game = TEAMS[ACES_AT_FEVER];
  await saveGameAssociations(ledger.lookup, [
    { internalId: MINTED_ACES_AT_FEVER, vendor: "wnba", vendorId: ACES_AT_FEVER, game },
    {
      internalId: MINTED_ACES_AT_FEVER,
      vendor: "espn",
      vendorId: ESPN_BOX_SCORES.games[ACES_AT_FEVER].eventId,
      game,
    },
  ]);
  await ledger.storage.put(nameIdentityModeKey(identityPolicy.league), "internal");
  return ledger;
}

/**
 * A store that keeps the season's schedule with Aces at Fever under its minted ID, and every
 * other document as `readOther` reads it.
 * @param {(key: string) => Promise<any>} [readOther]
 */
const keepMintedSchedule =
  (readOther = async () => null) =>
  async (/** @type {string} */ key) =>
    key === nameSchedulePath(2026)
      ? {
          year: 2026,
          games: listStoredGames(2026).map((game) =>
            game.id === ACES_AT_FEVER ? { ...game, id: MINTED_ACES_AT_FEVER } : game,
          ),
        }
      : readOther(key);

/**
 * The store's detail read, as a page's request reaches it, over a store that keeps `saved` beside
 * the minted schedule.
 * @param {ReturnType<typeof createLedger>} ledger
 * @param {Map<string, any>} saved
 * @param {(url: string) => Promise<Response>} fetchImpl
 */
function createMintedReadDetail(ledger, saved, fetchImpl) {
  const docs = {
    read: keepMintedSchedule(async (key) => saved.get(key) ?? null),
    update: async (/** @type {string} */ key, /** @type {(doc: any) => any} */ change) =>
      saved.set(key, change(saved.get(key) ?? null)),
  };
  return createReadDetail(
    /** @type {any} */ ({
      docs,
      fetchImpl,
      now: () => NOW,
      storage: createJobStorage(),
      recordIds: ledger.recordIds,
      identityLookup: ledger.lookup,
      countLeagueRead: async () => {},
    }),
  );
}

test("an old link's league ID opens the game the store keeps under its minted ID, without reading ESPN", async () => {
  const ledger = await mintAcesAtFever();
  const espn = createEspn();
  const kept = { id: MINTED_ACES_AT_FEVER, state: "final" };
  const saved = new Map([[`games/${MINTED_ACES_AT_FEVER}`, { boxScore: kept, lead: null }]]);
  const readDetail = createMintedReadDetail(ledger, saved, espn.fetchImpl);

  const response = await readDetail(
    new URL(`https://app.example/box-score?${nameGameQuery(ACES_AT_FEVER)}`),
  );

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), kept);
  assert.equal(espn.reads.length, 0);
});

test("a game asked by its minted ID reads ESPN's event the ledger ties to it, without the day's scoreboard", async () => {
  const ledger = await mintAcesAtFever();
  const espn = createEspn();
  const readDetail = createMintedReadDetail(ledger, new Map(), espn.fetchImpl);
  const query = nameGameQuery(ACES_AT_FEVER);
  query.set("id", MINTED_ACES_AT_FEVER);

  const response = await readDetail(new URL(`https://app.example/box-score?${query}`));

  assert.equal(response.status, 200);
  const box = await response.json();
  assert.deepEqual([box.id, box.away.score, box.home.score], [MINTED_ACES_AT_FEVER, 89, 99]);
  assert.deepEqual(espn.reads, [nameSummaryRequest(ESPN_BOX_SCORES.games[ACES_AT_FEVER].eventId)]);
});

/**
 * A game as the store keeps it in a season.
 * @param {string} id
 * @param {string} state
 * @param {[string | null, number | null]} away the away team and its score
 * @param {[string | null, number | null]} home
 * @param {object} [facts]
 */
const createGame = (id, state, [awayTeam, awayScore], [homeTeam, homeScore], facts = {}) => ({
  id,
  season: 2026,
  start: `2026-0${id.slice(-1)}-01T23:00:00Z`,
  state,
  away: { team: awayTeam, score: awayScore, record: "1-0" },
  home: { team: homeTeam, score: homeScore, record: "0-1" },
  ...facts,
});

// Fever and Aces games of every kind, and others', as the store keeps a season's.
const SEASON_GAMES = [
  createGame("1022600001", "final", ["IND", 84], ["LVA", 68]),
  createGame("1022600002", "final", ["LVA", 86], ["IND", 84], { isCupFinal: false }),
  createGame("1022600003", "final", ["NYL", 90], ["IND", 80]),
  createGame("1062600004", "final", ["IND", 77], ["LVA", 70], { isCupFinal: true }),
  createGame("1032600005", "final", ["IND", 120], ["LVA", 118], {
    allStar: { away: "Team Clark", home: "Team Wilson" },
  }),
  createGame("1042600006", "final", ["LVA", 89], ["IND", 99], { round: 2 }),
  createGame("1022600007", "in", ["IND", 40], ["LVA", 38]),
  createGame("1022600008", "pre", ["LVA", null], ["IND", null]),
];

test("a preview lists the two teams' finished regular-season meetings, either team at home, by their starts and scores", () => {
  const preview = describePreview(SEASON_GAMES, { season: 2026, away: "LVA", home: "IND" });
  assert.deepEqual(preview, {
    season: 2026,
    away: "LVA",
    home: "IND",
    meetings: [
      {
        start: "2026-01-01T23:00:00Z",
        away: { team: "IND", score: 84 },
        home: { team: "LVA", score: 68 },
      },
      {
        start: "2026-02-01T23:00:00Z",
        away: { team: "LVA", score: 86 },
        home: { team: "IND", score: 84 },
      },
    ],
  });
});

test("a preview leaves out the Cup's final, the All-Star Game, the playoffs, and games not yet final", () => {
  for (const id of ["1062600004", "1032600005", "1042600006", "1022600007", "1022600008"]) {
    const game = SEASON_GAMES.find((entry) => entry.id === id);
    const counted = { ...game, isCupFinal: false, allStar: undefined, round: null, state: "final" };
    const meetings = (games) =>
      describePreview(games, { season: 2026, away: "IND", home: "LVA" }).meetings.length;
    assert.equal(meetings([game]), 0, id);
    assert.equal(meetings([counted]), 1, id);
  }
});

/**
 * A store that keeps the season's games in its schedule, records each key it's asked for, and
 * keeps whatever `kept` holds.
 * @param {Record<string, any>} [kept]
 */
function keepSeasonGames(kept = {}) {
  /** @type {string[]} */
  const keys = [];
  const readDoc = async (/** @type {string} */ key) => {
    keys.push(key);
    if (key === nameSchedulePath(2026)) return { year: 2026, games: SEASON_GAMES };
    return kept[key] ?? null;
  };
  return { keys, readDoc };
}

/**
 * @param {ReturnType<typeof createPreviewServer>} server
 * @param {string} query
 * @param {(key: string) => Promise<any>} readDoc
 */
const askPreview = (server, query, readDoc) =>
  server.servePreview(new URL(`https://app.example/k3y/preview?${query}`), readDoc);

test("the preview route serves the meetings from the season's games the store keeps", async () => {
  const { keys, readDoc } = keepSeasonGames();
  const server = createPreviewServer({ now: () => NOW });

  const response = await askPreview(server, "season=2026&away=IND&home=LVA", readDoc);

  assert.equal(response.status, 200);
  assert.deepEqual(
    await response.json(),
    describePreview(SEASON_GAMES, { season: 2026, away: "IND", home: "LVA" }),
  );
  assert.deepEqual(keys.sort(), [
    nameMeetingsKey(2026, ["IND", "LVA"]),
    nameSchedulePath(2026),
    nameSeasonPath(2026),
  ]);
});

test("a preview of a season the store keeps no games for is a 404", async () => {
  const server = createPreviewServer({ now: () => NOW });
  const { readDoc } = keepSeasonGames();
  const response = await askPreview(server, "season=2025&away=IND&home=LVA", readDoc);
  assert.match(
    await assertErrorAnswer(response, 404, "not_found"),
    /^The store keeps no schedule for that season$/,
  );
});

test("a preview needs two different teams and a season, and is refused before reading the store otherwise", async () => {
  const { keys, readDoc } = keepSeasonGames();
  const server = createPreviewServer({ now: () => NOW });
  for (const query of [
    "away=IND",
    "away=IND&home=IND",
    "away=IND&home=XYZ",
    "away=IND&home=LVA&season=x",
  ]) {
    await assertErrorAnswer(await askPreview(server, query, readDoc), 400, "invalid_argument");
  }
  assert.deepEqual(keys, []);
});

test("each upcoming game's meetings are kept once for its two teams, whichever is home, from the season's games, and none while the store keeps none of them", () => {
  const games = [
    createGame("1042600123", "pre", ["IND", null], ["LVA", null]),
    createGame("1042600124", "pre", ["LVA", null], ["IND", null]),
    createGame("1042600201", "pre", ["NYL", null], [null, null]),
    createGame("1042600131", "final", ["WAS", 70], ["ATL", 80]),
  ];
  const nearestGames = [createGame("1022600009", "pre", ["NYL", null], ["IND", null])];

  const pairs = listUpcomingMeetings(SEASON_GAMES, { season: 2026, games, nearestGames });

  assert.deepEqual(pairs, [
    {
      season: 2026,
      teams: ["IND", "LVA"],
      meetings: describePreview(SEASON_GAMES, { season: 2026, away: "IND", home: "LVA" }).meetings,
    },
    {
      season: 2026,
      teams: ["IND", "NYL"],
      meetings: describePreview(SEASON_GAMES, { season: 2026, away: "NYL", home: "IND" }).meetings,
    },
  ]);
  assert.equal(pairs[1].meetings.length, 1);
  assert.equal(nameMeetingsKey(2026, ["LVA", "IND"]), "meetings/2026-IND-LVA");
  assert.deepEqual(listUpcomingMeetings([], { season: 2026, games }), []);
  const unmet = listUpcomingMeetings(SEASON_GAMES.slice(2, 3), { season: 2026, games });
  assert.deepEqual(unmet[0], { season: 2026, teams: ["IND", "LVA"], meetings: [] });
});

test("a preview from the meetings the store keeps is the one its games make, either team at home, read without the season's games", async () => {
  const [pair] = listUpcomingMeetings(SEASON_GAMES, {
    season: 2026,
    games: [createGame("1042600123", "pre", ["IND", null], ["LVA", null])],
  });
  for (const query of ["season=2026&away=IND&home=LVA", "season=2026&away=LVA&home=IND"]) {
    const server = createPreviewServer({ now: () => NOW });
    const kept = keepSeasonGames({ [nameMeetingsKey(2026, pair.teams)]: pair });
    const fromKept = await askPreview(server, query, kept.readDoc);
    assert.deepEqual(kept.keys, [nameMeetingsKey(2026, pair.teams)]);
    const fromGames = await askPreview(server, query, keepSeasonGames().readDoc);
    assert.deepEqual(await fromKept.json(), await fromGames.json());
  }
});

test("a preview from meetings kept with more than a meeting serves them without it", async () => {
  const [pair] = listUpcomingMeetings(SEASON_GAMES, {
    season: 2026,
    games: [createGame("1042600123", "pre", ["IND", null], ["LVA", null])],
  });
  const kept = {
    ...pair,
    meetings: pair.meetings.map((meeting, index) => ({
      ...meeting,
      id: `10226001${index}`,
      away: { ...meeting.away, record: "1-0" },
    })),
  };
  const server = createPreviewServer({ now: () => NOW });
  const response = await askPreview(server, "season=2026&away=IND&home=LVA", async () => kept);
  assert.deepEqual((await response.json()).meetings, pair.meetings);
});

test("a preview whose store fails to read fails", async () => {
  const server = createPreviewServer({ now: () => NOW });
  await assert.rejects(
    askPreview(server, "season=2026&away=IND&home=LVA", async () => {
      throw new Error("Storage unavailable");
    }),
    /Storage unavailable/,
  );
});
