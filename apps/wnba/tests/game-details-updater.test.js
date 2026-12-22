import { LEAGUE_RECORD_IDS } from "../../../shared/worker/identity.js";
import test from "node:test";
import assert from "node:assert/strict";
import { createBoxScoreServer } from "../worker/src/box-score.js";
import { createWnbaGameDetailsJob, RETIRED_MATCHES } from "../worker/src/game-details-updater.js";
import { createLeadServer } from "../worker/src/lead.js";
import {
  createEspnGameReader,
  nameScoreboardRequest,
  nameSummaryRequest,
} from "../worker/src/adapters/lead.js";
import { createDocs, createJobStorage } from "../../../tests/job-context.js";
import { saveEspnEvent } from "./game-ledger.js";
import { ESPN_BOX_SCORES } from "./espn-box-score-fixtures.js";

const MINUTE_MS = 60 * 1000;
const STATUS_KEY = "games/status";

/**
 * The details the job saved, apart from its status.
 * @param {{ writes: string[] }} docs
 */
const listDetailWrites = (docs) => docs.writes.filter((key) => key !== STATUS_KEY);

/**
 * A final of the fixture's, as the store keeps it in its season.
 * @param {string} id
 */
function createFinal(id) {
  const { away, home, start } = ESPN_BOX_SCORES.games[id].game;
  return {
    id,
    season: 2026,
    isCupFinal: false,
    state: "final",
    start,
    away: { team: away },
    home: { team: home },
  };
}

const VALKYRIES_AT_WINGS = createFinal("1042600112");
const ACES_AT_FEVER = createFinal("1042600122");
// Valkyries at Wings ended three hours after it started, and the job first runs a minute later.
const END = Date.parse(VALKYRIES_AT_WINGS.start) + 3 * 60 * MINUTE_MS;
const NOW = END + MINUTE_MS;
const JUST_ENDED = { ...VALKYRIES_AT_WINGS, end: new Date(END).toISOString() };

/**
 * ESPN's answers, by request: each game's day scoreboard and its summary, as `changeSummary`
 * leaves it.
 * @param {(summary: any) => any} [changeSummary]
 * @returns {Record<string, any>}
 */
const listAnswers = (changeSummary = (summary) => summary) =>
  Object.fromEntries(
    Object.values(ESPN_BOX_SCORES.games).flatMap(({ game, eventId, scoreboard, summary }) => [
      [nameScoreboardRequest(game.start), scoreboard],
      [nameSummaryRequest(eventId), changeSummary(structuredClone(summary))],
    ]),
  );

/**
 * A summary ESPN still holds as under way.
 * @param {any} summary
 */
function holdUnderWay(summary) {
  summary.header.competitions[0].status.type = { state: "in", completed: false };
  return summary;
}

/**
 * Answers each request from `answer`, recording it, or refuses it.
 * @param {(url: string) => any} answer
 */
function createEspnFetch(answer) {
  /** @type {string[]} */
  const requests = [];
  /** @param {string} url */
  const fetchImpl = async (url) => {
    requests.push(url);
    const body = answer(url);
    return body === undefined
      ? new Response("Not found", { status: 404 })
      : new Response(JSON.stringify(body));
  };
  return { requests, fetchImpl };
}

/**
 * A store whose current season is 2026, keeping `seasons`, with each season's playoff games and any
 * nearest games, and the job that keeps its finals' details, run as the store runs it.
 * @param {{ seasons?: Record<number, any[]>, nearest?: Record<number, any[]>, kept?: Record<string, any>, answer?: (url: string) => any, identityLookup?: any, recordIds?: import("../../../shared/worker/identity.js").RecordIds }} [options]
 *   `kept` is any other documents the store keeps
 */
function createRun({
  seasons = { 2026: [JUST_ENDED, ACES_AT_FEVER] },
  nearest = {},
  kept = {},
  answer = (url) => listAnswers()[url],
  identityLookup = null,
  recordIds = LEAGUE_RECORD_IDS,
} = {}) {
  const docs = createDocs({
    "live/current": { season: 2026 },
    ...kept,
    ...Object.fromEntries(
      Object.entries(seasons).map(([year, games]) => [
        `seasons/${year}`,
        { year: Number(year), games, ...(nearest[year] && { nearestGames: nearest[year] }) },
      ]),
    ),
  });
  const storage = createJobStorage();
  const espn = createEspnFetch(answer);
  const clock = { now: NOW };
  const job = createWnbaGameDetailsJob();
  const runJob = () =>
    job.updateStore({
      docs,
      storage,
      createLoadSnapshot: () => async () => null,
      env: {},
      recordIds,
      identityLookup,
      fetchImpl: espn.fetchImpl,
      now: () => clock.now,
    });
  /** @param {number} minutes */
  const wait = (minutes) => {
    clock.now += minutes * MINUTE_MS;
  };
  /** Takes the requests made since the last take. */
  const takeRequests = () => espn.requests.splice(0);
  return { docs, storage, runJob, wait, takeRequests };
}

/**
 * ESPN's requests for a game of the fixture's: its day's scoreboard, then its summary.
 * @param {string} id
 */
const listGameRequests = (id) => [
  nameScoreboardRequest(ESPN_BOX_SCORES.games[id].game.start),
  nameSummaryRequest(ESPN_BOX_SCORES.games[id].eventId),
];

/**
 * What the Worker answers for a route, from the store when `docs` is given, or from ESPN, with
 * the requests it made.
 * @param {"box-score" | "lead"} route
 * @param {Record<string, string>} params
 * @param {{ read: (key: string) => Promise<any> }} docs
 */
async function askWorker(route, params, docs) {
  const espn = createEspnFetch((url) => listAnswers()[url]);
  const url = new URL(`https://wnba.test/${route}?${new URLSearchParams(params)}`);
  const readDoc = (/** @type {string} */ key) => docs.read(key);
  const response =
    route === "box-score"
      ? await createBoxScoreServer({
          recordIds: LEAGUE_RECORD_IDS,
          espnGames: createEspnGameReader({ fetchImpl: espn.fetchImpl }),
        }).serveBoxScore(url, readDoc)
      : await createLeadServer({ fetchImpl: espn.fetchImpl }).serveLead(url, readDoc);
  return { status: response.status, body: await response.json(), requests: espn.requests };
}

test("a final's box score and lead from the store are the ones ESPN answers, and read nothing", async () => {
  const { docs, runJob, wait } = createRun();
  await runJob();
  wait(10);
  await runJob();
  const withoutDetails = {
    read: (/** @type {string} */ key) => (key.startsWith("games/") ? null : docs.read(key)),
  };

  for (const game of [VALKYRIES_AT_WINGS, ACES_AT_FEVER]) {
    const params = {
      id: game.id,
      away: game.away.team,
      home: game.home.team,
      start: game.start,
      season: String(game.season),
    };
    for (const route of /** @type {const} */ (["box-score", "lead"])) {
      const fromStore = await askWorker(route, params, docs);
      const fromEspn = await askWorker(route, params, withoutDetails);
      assert.equal(fromStore.status, 200);
      assert.deepEqual(fromStore.body, fromEspn.body);
      assert.deepEqual(fromStore.requests, []);
      assert.ok(fromEspn.requests.length > 0);
    }
  }
});

test("a final's players are named by the store's ids for their ESPN ids", async () => {
  /** @type {import("../../../shared/worker/identity.js").RecordIds} */
  const recordIds = {
    ...LEAGUE_RECORD_IDS,
    nameStoreIds: async (type, records) =>
      new Map(records.map(({ vendorId }) => [vendorId, `p_${vendorId.padStart(12, "0")}`])),
  };
  const { docs, runJob } = createRun({ seasons: { 2026: [ACES_AT_FEVER] }, recordIds });

  await runJob();

  const { boxScore } = await docs.read(`games/${ACES_AT_FEVER.id}`);
  const ids = [...boxScore.away.players, ...boxScore.home.players].map(({ id }) => id);
  assert.ok(ids.length > 0);
  assert.ok(ids.every((id) => /^p_0+\d+$/.test(id)));
});

test("a game that just ended is read at once, again once ESPN has caught up, and never after", async () => {
  const { docs, runJob, wait, takeRequests } = createRun({ seasons: { 2026: [JUST_ENDED] } });

  await runJob();
  assert.deepEqual(takeRequests(), listGameRequests(VALKYRIES_AT_WINGS.id));
  wait(5);
  await runJob();
  assert.deepEqual(takeRequests(), []);
  wait(5);
  await runJob();
  assert.deepEqual(takeRequests(), listGameRequests(VALKYRIES_AT_WINGS.id));
  assert.deepEqual(
    listDetailWrites(docs),
    [`games/${VALKYRIES_AT_WINGS.id}`],
    "nothing changed to save",
  );
  for (const minutes of [10, 60, 24 * 60]) {
    wait(minutes);
    await runJob();
    assert.deepEqual(takeRequests(), []);
  }
});

test("a final ESPN still holds as under way is read every ten minutes for two hours, then every hour until ESPN gives it final", async () => {
  let isUnderWay = true;
  const { docs, runJob, wait, takeRequests } = createRun({
    seasons: { 2026: [ACES_AT_FEVER] },
    answer: (url) => listAnswers(isUnderWay ? holdUnderWay : undefined)[url],
  });
  await runJob();
  takeRequests();
  assert.equal((await docs.read(`games/${ACES_AT_FEVER.id}`)).boxScore.state, "live");

  /** @type {number[]} */
  const readAt = [];
  for (let minutes = 5; minutes <= 6 * 60; minutes += 5) {
    if (minutes === 5 * 60) isUnderWay = false;
    wait(5);
    await runJob();
    if (takeRequests().length) readAt.push(minutes);
  }

  assert.deepEqual(readAt, [10, 20, 30, 40, 50, 60, 70, 80, 90, 100, 110, 120, 180, 240, 300]);
  assert.equal((await docs.read(`games/${ACES_AT_FEVER.id}`)).boxScore.state, "final");
});

test("a final ESPN never answers for is read every ten minutes for two hours, then left, since the store keeps no box score of it", async () => {
  const { docs, runJob, wait, takeRequests } = createRun({
    seasons: { 2026: [ACES_AT_FEVER] },
    answer: () => undefined,
  });
  await runJob();
  takeRequests();

  /** @type {number[]} */
  const readAt = [];
  for (let minutes = 5; minutes <= 5 * 60; minutes += 5) {
    wait(5);
    await runJob();
    if (takeRequests().length) readAt.push(minutes);
  }

  assert.deepEqual(readAt, [10, 20, 30, 40, 50, 60, 70, 80, 90, 100, 110, 120]);
  assert.equal(await docs.read(`games/${ACES_AT_FEVER.id}`), null);
});

test("a kept box score marked final that isn't a valid one is read every hour after two hours, as one ESPN holds as under way is", async () => {
  const { runJob, wait, takeRequests } = createRun({
    seasons: { 2026: [ACES_AT_FEVER] },
    kept: { [`games/${ACES_AT_FEVER.id}`]: { boxScore: { state: "final" }, lead: null } },
    answer: () => undefined,
  });
  await runJob();
  takeRequests();

  /** @type {number[]} */
  const readAt = [];
  for (let minutes = 5; minutes <= 4 * 60; minutes += 5) {
    wait(5);
    await runJob();
    if (takeRequests().length) readAt.push(minutes);
  }

  assert.deepEqual(readAt, [10, 20, 30, 40, 50, 60, 70, 80, 90, 100, 110, 120, 180, 240]);
});

test("a final's details read the summary of the ESPN event the ledger names, with no scoreboard", async () => {
  const { away, home, start } = VALKYRIES_AT_WINGS;
  const identityLookup = await saveEspnEvent(
    { id: VALKYRIES_AT_WINGS.id, away: away.team, home: home.team, start },
    ESPN_BOX_SCORES.games[VALKYRIES_AT_WINGS.id].eventId,
  );
  const { docs, runJob, takeRequests } = createRun({
    seasons: { 2026: [JUST_ENDED] },
    identityLookup,
  });

  await runJob();

  assert.deepEqual(takeRequests(), [
    nameSummaryRequest(ESPN_BOX_SCORES.games[VALKYRIES_AT_WINGS.id].eventId),
  ]);
  const saved = await docs.read(`games/${VALKYRIES_AT_WINGS.id}`);
  assert.deepEqual([saved.boxScore.state, saved.lead.isOver], ["final", true]);
});

test("a game the store never saw live is kept from its first read", async () => {
  const { runJob, wait, takeRequests } = createRun({ seasons: { 2026: [ACES_AT_FEVER] } });

  await runJob();
  assert.deepEqual(takeRequests(), listGameRequests(ACES_AT_FEVER.id));
  wait(10);
  await runJob();
  assert.deepEqual(takeRequests(), []);
});

test("a run that finds nothing new reads nothing from ESPN and saves nothing", async () => {
  const { docs, runJob, wait, takeRequests } = createRun();
  await runJob();
  wait(10);
  await runJob();
  takeRequests();
  const writes = listDetailWrites(docs).length;

  wait(10);
  await runJob();

  assert.deepEqual(takeRequests(), []);
  assert.equal(listDetailWrites(docs).length, writes);
});

test("a game still to start or being played is left to the pages watching it", async () => {
  const { docs, runJob, takeRequests } = createRun({
    seasons: {
      2026: [
        { ...VALKYRIES_AT_WINGS, state: "live" },
        { ...ACES_AT_FEVER, state: "pre" },
      ],
    },
  });

  await runJob();

  assert.deepEqual(takeRequests(), []);
  assert.deepEqual(listDetailWrites(docs), []);
});

/**
 * A season's finals, one a day from September 10, newest last.
 * @param {number} year
 * @param {number} count
 */
const listFinals = (year, count) =>
  Array.from({ length: count }, (_, index) => ({
    ...ACES_AT_FEVER,
    id: `10${year % 100}${String(index).padStart(6, "0")}`,
    season: year,
    start: `${year}-09-${String(index + 10).padStart(2, "0")}T23:00:00Z`,
  }));

/**
 * ESPN's answers for Aces at Fever, its scoreboard for any day's.
 * @param {string} url
 */
const answerAsAcesAtFever = (url) =>
  url.includes("/scoreboard?")
    ? ESPN_BOX_SCORES.games[ACES_AT_FEVER.id].scoreboard
    : listAnswers()[url];

/**
 * The games whose day's scoreboard was read, by id.
 * @param {string[]} requests
 * @param {any[]} games
 */
const listScoreboardGames = (requests, games) =>
  requests.flatMap((url) =>
    games.filter((game) => nameScoreboardRequest(game.start) === url).map(({ id }) => id),
  );

test("finals fill a few a run, newest first, the current season's and then each season's the store keeps from before", async () => {
  const games = [...listFinals(2026, 6), ...listFinals(2025, 3)];
  const { runJob, wait, takeRequests } = createRun({
    seasons: { 2026: listFinals(2026, 6), 2025: listFinals(2025, 3) },
    answer: answerAsAcesAtFever,
  });

  const runs = [];
  for (let run = 0; run < 4; run += 1) {
    await runJob();
    runs.push(listScoreboardGames(takeRequests(), games));
    wait(2);
  }

  assert.deepEqual(runs, [
    ["1026000005", "1026000004", "1026000003", "1026000002"],
    ["1026000001", "1026000000", "1025000002", "1025000001"],
    ["1025000000"],
    [],
  ]);
});

test("each team's last game is kept too, from the regular season as from the playoffs, and a game in both is read once", async () => {
  const { docs, runJob, takeRequests } = createRun({
    seasons: { 2026: [ACES_AT_FEVER] },
    nearest: { 2026: [VALKYRIES_AT_WINGS, ACES_AT_FEVER] },
  });

  await runJob();

  assert.deepEqual(listScoreboardGames(takeRequests(), [ACES_AT_FEVER, VALKYRIES_AT_WINGS]), [
    VALKYRIES_AT_WINGS.id,
    ACES_AT_FEVER.id,
  ]);
  assert.deepEqual(listDetailWrites(docs).sort(), [
    `games/${VALKYRIES_AT_WINGS.id}`,
    `games/${ACES_AT_FEVER.id}`,
  ]);
});

test("a game the season's games hold as final keeps its box score while a team's nearest still hold it as live", async () => {
  const { docs, runJob } = createRun({
    seasons: { 2026: [ACES_AT_FEVER] },
    nearest: { 2026: [{ ...ACES_AT_FEVER, state: "live" }] },
  });

  await runJob();

  const saved = await docs.read(`games/${ACES_AT_FEVER.id}`);
  assert.equal(saved?.boxScore?.state, "final");
});

test("a read that fails keeps what was saved, and is tried again every ten minutes for two hours", async () => {
  let isEspnDown = false;
  const { docs, runJob, wait, takeRequests } = createRun({
    seasons: { 2026: [JUST_ENDED] },
    answer: (url) => (isEspnDown ? undefined : listAnswers()[url]),
  });
  await runJob();
  const saved = await docs.read(`games/${VALKYRIES_AT_WINGS.id}`);
  assert.equal(saved.boxScore.state, "final");
  assert.equal(saved.lead.isOver, true);
  takeRequests();

  isEspnDown = true;
  /** @type {number[]} */
  const readAt = [];
  for (let minutes = 0; minutes <= 3 * 60; minutes += 5) {
    wait(5);
    await runJob();
    if (takeRequests().length) readAt.push(minutes + 5);
  }

  assert.deepEqual(readAt, [10, 20, 30, 40, 50, 60, 70, 80, 90, 100, 110, 120]);
  assert.deepEqual(await docs.read(`games/${VALKYRIES_AT_WINGS.id}`), saved);
});

test("a final's box score takes its season, Cup Final and round from the game as stored", async () => {
  for (const facts of [{ isCupFinal: true }, { isCupFinal: false, round: 2 }]) {
    const { docs, runJob } = createRun({ seasons: { 2026: [{ ...ACES_AT_FEVER, ...facts }] } });
    await runJob();
    const { boxScore } = await docs.read(`games/${ACES_AT_FEVER.id}`);
    assert.deepEqual(
      [boxScore.season, boxScore.isCupFinal, boxScore.round],
      [2026, facts.isCupFinal, facts.round],
    );
  }
});

test("only a season's finals keep their reads, so a team's game no longer among its nearest leaves them", async () => {
  const seattlesLast = { ...ACES_AT_FEVER, id: "1022600325", start: "2026-09-24T02:00:00Z" };
  const { docs, storage, runJob, wait } = createRun({
    seasons: { 2026: [ACES_AT_FEVER] },
    nearest: { 2026: [seattlesLast] },
  });
  await runJob();
  assert.deepEqual(
    Object.keys(storage.stored.get("final-reads:2026")).sort(),
    [ACES_AT_FEVER.id, seattlesLast.id].sort(),
  );

  const season = await docs.read("seasons/2026");
  await docs.write("seasons/2026", { ...season, nearestGames: [] });
  wait(10);
  await runJob();

  assert.deepEqual(Object.keys(storage.stored.get("final-reads:2026")), [ACES_AT_FEVER.id]);
});

test("the reads the WNBA's own job kept are taken as the shared job's, so no final is read again, and then forgotten", async () => {
  const { storage, runJob, takeRequests } = createRun();
  const doneRead = { firstReadAt: 0, readAt: 0, isDone: true };
  await storage.put("reads:2026", {
    [VALKYRIES_AT_WINGS.id]: doneRead,
    [ACES_AT_FEVER.id]: doneRead,
  });

  await runJob();

  assert.deepEqual(takeRequests(), []);
  assert.equal(storage.stored.has("reads:2026"), false);
  assert.deepEqual(
    Object.keys(storage.stored.get("final-reads:2026")).sort(),
    [ACES_AT_FEVER.id, VALKYRIES_AT_WINGS.id].sort(),
  );
});

test("the ESPN events the store kept beside each game go, since the identity ledger names them", async () => {
  const matchKeys = [VALKYRIES_AT_WINGS, ACES_AT_FEVER].map(({ id }) => `${RETIRED_MATCHES}/${id}`);
  const kept = Object.fromEntries(
    [VALKYRIES_AT_WINGS, ACES_AT_FEVER].map(({ id }, index) => [
      matchKeys[index],
      { id, eventId: `40${index}` },
    ]),
  );
  const { docs, runJob } = createRun({ kept });

  await runJob();

  assert.deepEqual(
    matchKeys.filter((key) => docs.stored.has(key)),
    [],
  );
  assert.deepEqual(
    docs.removals.filter((key) => key.startsWith(`${RETIRED_MATCHES}/`)).sort(),
    [...matchKeys].sort(),
  );
});

test("a past season whose every final is read isn't looked through again", async () => {
  const { docs, runJob, wait, takeRequests } = createRun({
    seasons: { 2026: [], 2025: listFinals(2025, 1) },
    answer: answerAsAcesAtFever,
  });
  await runJob();
  assert.ok(takeRequests().length > 0);

  const season = await docs.read("seasons/2025");
  await docs.write("seasons/2025", { ...season, games: listFinals(2025, 2) });
  wait(10);
  await runJob();

  assert.deepEqual(takeRequests(), []);
});

test("each run saves its status: when it ran, how many requests it made, and a read that failed", async () => {
  let isEspnDown = true;
  const { docs, runJob, wait } = createRun({
    seasons: { 2026: [ACES_AT_FEVER] },
    answer: (url) => (isEspnDown ? undefined : listAnswers()[url]),
  });

  await runJob();
  const failed = await docs.read(STATUS_KEY);
  assert.equal(failed.ranAt, new Date(NOW).toISOString());
  assert.equal(failed.requests, 1);
  assert.match(failed.lastFailure.message, /^Reading game 1042600122's details failed: /);

  isEspnDown = false;
  wait(10);
  await runJob();
  const read = await docs.read(STATUS_KEY);
  assert.equal(read.ranAt, new Date(NOW + 10 * MINUTE_MS).toISOString());
  assert.equal(read.requests, 2);
  assert.deepEqual(read.lastFailure, failed.lastFailure);
});

test("a final's read keeps a lead saved while it ran beside the box score it read, and is read again", async () => {
  const key = `games/${VALKYRIES_AT_WINGS.id}`;
  const { docs, runJob, wait, takeRequests } = createRun({
    kept: { [key]: { boxScore: null, lead: null } },
    seasons: { 2026: [JUST_ENDED] },
  });
  const readDoc = docs.read;
  let isSaved = false;
  docs.read = async (readKey) => {
    const value = await readDoc(readKey);
    if (readKey === key && !isSaved) {
      isSaved = true;
      await docs.update(key, (latest) => ({ ...latest, lead: "newer" }));
    }
    return value;
  };

  await runJob();

  const kept = docs.stored.get(key);
  assert.equal(kept.lead, "newer");
  assert.ok(kept.boxScore, "the box score it read lands beside the newer lead");
  takeRequests();
  wait(10);
  await runJob();
  assert.ok(takeRequests().length, "a read that lost its lead is read again");
});

test("a final whose stored details carry the store's own facts counts as read whole", async () => {
  const key = `games/${VALKYRIES_AT_WINGS.id}`;
  const { runJob, wait, takeRequests } = createRun({
    kept: { [key]: { boxScore: null, lead: null, season: 2026, isCupFinal: false } },
    seasons: { 2026: [JUST_ENDED] },
  });
  await runJob();
  wait(5);
  await runJob();
  wait(10);
  await runJob();
  takeRequests();
  wait(10);
  await runJob();
  assert.deepEqual(takeRequests(), []);
});
