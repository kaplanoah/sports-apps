import { LEAGUE_RECORD_IDS } from "../../../shared/worker/identity.js";
import test from "node:test";
import assert from "node:assert/strict";
import { describeEspnBoxScore } from "../worker/src/adapters/espn-box-score.js";
import { nameScoreboardRequest, nameSummaryRequest } from "../worker/src/adapters/lead.js";
import { createWatchedGameLoader } from "../worker/src/watched-games.js";
import { saveEspnEvent } from "./game-ledger.js";
import { ESPN_BOX_SCORES, readLiveSummary } from "./espn-box-score-fixtures.js";

const ID = "1042600112";
const { game: TEAMS, eventId: EVENT_ID, scoreboard: SCOREBOARD } = ESPN_BOX_SCORES.games[ID];
const liveSummary = readLiveSummary(ID);

/**
 * @param {string} state
 * @param {object} [facts]
 */
const createGame = (state, facts = {}) => ({
  id: ID,
  season: 2026,
  isCupFinal: false,
  state,
  away: { team: TEAMS.away },
  home: { team: TEAMS.home },
  start: TEAMS.start,
  ...facts,
});

/** @param {string} state */
const createSnapshot = (state) => ({ season: 2026, games: [createGame(state)], nearestGames: [] });

/**
 * @param {{ refuse?: boolean, identityLookup?: any }} [options]
 */
function createLoader({ refuse = false, identityLookup = null } = {}) {
  /** @type {Record<string, any>} */
  const answers = {
    [nameScoreboardRequest(TEAMS.start)]: SCOREBOARD,
    [nameSummaryRequest(EVENT_ID)]: liveSummary,
  };
  /** @type {string[]} */
  const reads = [];
  const fetchImpl = async (/** @type {string} */ url) => {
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

/** The box score ESPN's live summary makes, each player named by her ESPN id. */
function describeLiveBoxScore() {
  const players = [liveSummary.boxscore.players[0], liveSummary.boxscore.players[1]].flatMap(
    (team) => team.statistics[0].athletes.map(({ athlete }) => String(athlete.id)),
  );
  return describeEspnBoxScore(
    liveSummary,
    { id: ID, season: 2026, isCupFinal: false },
    new Map(players.map((id) => [id, id])),
  );
}

test("a live game's details are its box score and its lead, read from one ESPN summary", async () => {
  const { reads, loadWatchedGame } = createLoader();
  const details = await loadWatchedGame(ID, createSnapshot("live"), null);
  assert.deepEqual(details.boxScore, describeLiveBoxScore());
  assert.equal(details.boxScore.state, "live");
  assert.equal(details.lead.periods, 5);
  assert.equal(reads.filter((url) => url === nameSummaryRequest(EVENT_ID)).length, 1);
});

test("a live game's details read the summary of the ESPN event the ledger names, with no scoreboard", async () => {
  const lookup = await saveEspnEvent(
    { id: ID, away: TEAMS.away, home: TEAMS.home, start: TEAMS.start },
    EVENT_ID,
  );
  const { reads, loadWatchedGame } = createLoader({ identityLookup: lookup });
  const details = await loadWatchedGame(ID, createSnapshot("live"), null);
  assert.equal(details.lead.periods, 5);
  assert.deepEqual(reads, [nameSummaryRequest(EVENT_ID)]);
});

test("while the ledger fails, a live game's details find its ESPN event on the day's scoreboard", async () => {
  const identityLookup = {
    readVendorId: async () => {
      throw new Error("Identity ledger unavailable");
    },
  };
  const { reads, loadWatchedGame } = createLoader({ identityLookup });
  const details = await loadWatchedGame(ID, createSnapshot("live"), null);
  assert.equal(details.lead.periods, 5);
  assert.ok(reads.includes(nameScoreboardRequest(TEAMS.start)));
});

test("a team's nearest game is watched like a playoff game", async () => {
  const { loadWatchedGame } = createLoader();
  const snapshot = { season: 2026, games: [], nearestGames: [createGame("live")] };
  const details = await loadWatchedGame(ID, snapshot, null);
  assert.deepEqual(details.boxScore, describeLiveBoxScore());
});

test("a game that hasn't started, or whose final box score is saved, needs no reads", async () => {
  const { reads, loadWatchedGame } = createLoader();
  assert.equal(await loadWatchedGame(ID, createSnapshot("pre"), null), null);
  const saved = { boxScore: { ...describeLiveBoxScore(), state: "final" }, lead: null };
  assert.equal(await loadWatchedGame(ID, createSnapshot("final"), saved), null);
  assert.equal(await loadWatchedGame("1042600999", createSnapshot("live"), null), null);
  assert.deepEqual(reads, []);
});

test("a saved box score marked final that isn't a whole box score is read again", async () => {
  const { reads, loadWatchedGame } = createLoader();
  const saved = { boxScore: { state: "final" }, lead: null };
  const details = await loadWatchedGame(ID, createSnapshot("final"), saved);
  assert.deepEqual(details.boxScore, describeLiveBoxScore());
  assert.equal(reads.filter((url) => url === nameSummaryRequest(EVENT_ID)).length, 1);
});

test("a live game's box score takes its season, Cup Final and round from the game as stored", async () => {
  const { loadWatchedGame } = createLoader();
  for (const facts of [{ isCupFinal: true }, { isCupFinal: false, round: 2 }]) {
    const snapshot = { season: 2026, games: [createGame("live", facts)], nearestGames: [] };
    const { boxScore } = await loadWatchedGame(ID, snapshot, null);
    assert.deepEqual(
      [boxScore.season, boxScore.isCupFinal, boxScore.round],
      [2026, facts.isCupFinal, facts.round],
    );
  }
});

test("a read that fails keeps the details saved", async () => {
  const { loadWatchedGame } = createLoader({ refuse: true });
  const saved = { boxScore: { state: "live", away: {}, home: {} }, lead: { periods: 4 } };
  assert.deepEqual(await loadWatchedGame(ID, createSnapshot("live"), saved), saved);
});
