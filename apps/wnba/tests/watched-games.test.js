import { LEAGUE_STORE_IDS } from "../../../shared/worker/basketball-season.js";
import { LEAGUE_RECORD_IDS } from "../../../shared/worker/identity.js";
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { namePlayerIndexKey } from "#shared/page-search.js";
import { describeBoxScore, nameBoxScoreRequest } from "../worker/src/adapters/box-score.js";
import { nameScoreboardRequest, nameSummaryRequest } from "../worker/src/adapters/lead.js";
import { createWatchedGameLoader } from "../worker/src/watched-games.js";
import { readPlayerIndex } from "./player-fixtures.js";
import { saveEspnEvent } from "./game-ledger.js";

const GAMES = JSON.parse(
  readFileSync(`${import.meta.dirname}/fixtures/2026-10-01-games.json`, "utf8"),
);
// Valkyries at Wings, Game 2, which went to overtime.
const LEAD = JSON.parse(
  readFileSync(`${import.meta.dirname}/fixtures/2026-10-01-espn-lead.json`, "utf8"),
);
// The same game's summary on ESPN, with its box score.
const ESPN = JSON.parse(
  readFileSync(`${import.meta.dirname}/fixtures/2026-10-29-espn-box-scores.json`, "utf8"),
);
const ID = "1042600112";
const liveBoxScore = structuredClone(GAMES.boxScores[ID]);
Object.assign(liveBoxScore.game, { gameStatus: 2, period: 3 });

/** @param {string} state */
const createGame = (state) => ({
  id: ID,
  season: 2026,
  isCupFinal: false,
  state,
  away: { team: "GSV" },
  home: { team: "DAL" },
  start: LEAD.game.start,
});

/** @param {string} state */
const createSnapshot = (state) => ({ games: [createGame(state)], nearestGames: [] });

/**
 * @param {{ refuse?: boolean, answers?: Record<string, any>, identityLookup?: any }} [options]
 */
function createLoader({
  refuse = false,
  identityLookup = null,
  answers = {
    [nameBoxScoreRequest(ID)]: liveBoxScore,
    [nameScoreboardRequest(LEAD.game.start)]: LEAD.scoreboard,
    [nameSummaryRequest(LEAD.eventId)]: LEAD.summary,
  },
} = {}) {
  const reads = [];
  const fetchImpl = async (url) => {
    reads.push(url);
    if (refuse || !(url in answers)) return new Response("", { status: 503 });
    return new Response(JSON.stringify(answers[url]));
  };
  return {
    reads,
    loadWatchedGame: createWatchedGameLoader({
      recordIds: LEAGUE_RECORD_IDS,
      identityLookup,
      fetchImpl,
    }),
  };
}

test("a live game's details are its box score and its lead", async () => {
  const { loadWatchedGame } = createLoader();
  const details = await loadWatchedGame(ID, createSnapshot("live"), null, async () => null);
  assert.deepEqual(details.boxScore, describeBoxScore(liveBoxScore, LEAGUE_STORE_IDS));
  assert.equal(details.lead.periods, 5);
});

test("a live game's lead reads the summary of the ESPN event the ledger names, with no scoreboard", async () => {
  const lookup = await saveEspnEvent(
    { id: ID, away: "GSV", home: "DAL", start: LEAD.game.start },
    LEAD.eventId,
  );
  const { reads, loadWatchedGame } = createLoader({ identityLookup: lookup });
  const details = await loadWatchedGame(ID, createSnapshot("live"), null, async () => null);
  assert.equal(details.lead.periods, 5);
  assert.deepEqual(
    [...reads].sort(),
    [nameBoxScoreRequest(ID), nameSummaryRequest(LEAD.eventId)].sort(),
  );
});

test("while the ledger fails, a live game's lead finds its ESPN event on the day's scoreboard", async () => {
  const identityLookup = {
    readVendorId: async () => {
      throw new Error("Identity ledger unavailable");
    },
  };
  const { reads, loadWatchedGame } = createLoader({ identityLookup });
  const details = await loadWatchedGame(ID, createSnapshot("live"), null, async () => null);
  assert.equal(details.lead.periods, 5);
  assert.ok(reads.includes(nameScoreboardRequest(LEAD.game.start)));
});

test("a team's nearest game is watched like a playoff game", async () => {
  const { loadWatchedGame } = createLoader();
  const snapshot = { games: [], nearestGames: [createGame("live")] };
  const details = await loadWatchedGame(ID, snapshot, null, async () => null);
  assert.deepEqual(details.boxScore, describeBoxScore(liveBoxScore, LEAGUE_STORE_IDS));
});

test("a game that hasn't started, or whose final box score is saved, needs no reads", async () => {
  const { reads, loadWatchedGame } = createLoader();
  assert.equal(await loadWatchedGame(ID, createSnapshot("pre"), null, async () => null), null);
  const saved = { boxScore: { state: "final" }, lead: null };
  assert.equal(await loadWatchedGame(ID, createSnapshot("final"), saved, async () => null), null);
  assert.equal(
    await loadWatchedGame("1042600999", createSnapshot("live"), null, async () => null),
    null,
  );
  assert.deepEqual(reads, []);
});

test("while the league refuses a live game's box score, it comes from ESPN's, read with the lead from one summary", async () => {
  const { eventId, scoreboard, summary } = ESPN.games[ID];
  const { reads, loadWatchedGame } = createLoader({
    answers: {
      [nameScoreboardRequest(LEAD.game.start)]: scoreboard,
      [nameSummaryRequest(eventId)]: summary,
    },
  });
  const readDoc = async (/** @type {string} */ key) =>
    key === namePlayerIndexKey(2026) ? readPlayerIndex() : null;

  const details = await loadWatchedGame(ID, createSnapshot("live"), null, readDoc);

  const fromLeague = describeBoxScore(GAMES.boxScores[ID], LEAGUE_STORE_IDS);
  /** @param {any} box */
  const listIds = (box) => [...box.away.players, ...box.home.players].map(({ id }) => id).sort();
  assert.deepEqual(
    [details.boxScore.away.score, listIds(details.boxScore)],
    [fromLeague.away.score, listIds(fromLeague)],
  );
  assert.equal(details.lead.periods, 5);
  assert.equal(reads.filter((url) => url === nameSummaryRequest(eventId)).length, 1);
});

test("ESPN's stand-in for a live game takes its Cup Final from the game as stored", async () => {
  const { eventId, scoreboard, summary } = ESPN.games[ID];
  const { loadWatchedGame } = createLoader({
    answers: {
      [nameScoreboardRequest(LEAD.game.start)]: scoreboard,
      [nameSummaryRequest(eventId)]: summary,
    },
  });
  for (const isCupFinal of [true, false]) {
    const snapshot = { games: [{ ...createGame("live"), isCupFinal }], nearestGames: [] };
    const details = await loadWatchedGame(ID, snapshot, null, async () => null);
    assert.equal(details.boxScore.isCupFinal, isCupFinal);
  }
});

test("a read that fails keeps the details saved", async () => {
  const { loadWatchedGame } = createLoader({ refuse: true });
  const saved = { boxScore: { state: "live", away: {}, home: {} }, lead: { periods: 4 } };
  assert.deepEqual(
    await loadWatchedGame(ID, createSnapshot("live"), saved, async () => null),
    saved,
  );
});
