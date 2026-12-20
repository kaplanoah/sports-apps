import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  describeEspnBoxScore,
  listBoxScorePlayers,
} from "../worker/src/adapters/espn-box-score.js";
import { ESPN_BOX_SCORES, mintPlayerIds } from "./espn-box-score-fixtures.js";

// The league's own box scores of the games ESPN's fixture holds, recorded while it still answered.
const LEAGUE = JSON.parse(
  readFileSync(`${import.meta.dirname}/fixtures/2026-10-01-games.json`, "utf8"),
).boxScores;

/**
 * What the league's box score says of one team, in the shape the store serves.
 * @param {any} team the league's team in its box score
 */
const describeLeagueTeam = ({ teamTricode, score, periods, statistics }) => ({
  team: teamTricode,
  score,
  periods: periods.map((/** @type {any} */ period) => period.score),
  stats: {
    fieldGoals: [statistics.fieldGoalsMade, statistics.fieldGoalsAttempted],
    threePointers: [statistics.threePointersMade, statistics.threePointersAttempted],
    freeThrows: [statistics.freeThrowsMade, statistics.freeThrowsAttempted],
    rebounds: statistics.reboundsTotal,
    assists: statistics.assists,
    turnovers: statistics.turnoversTotal,
    paintPoints: statistics.pointsInThePaint,
    benchPoints: statistics.benchPoints,
    biggestLead: statistics.biggestLead,
  },
});

/** @param {any} team a team in the store's box score */
const describeTeam = ({ team, score, periods, stats }) => ({ team, score, periods, stats });

test("ESPN's box score of a final gives every number the game sheet shows as the league's did", () => {
  for (const [id, { summary }] of Object.entries(ESPN_BOX_SCORES.games)) {
    const box = describeEspnBoxScore(summary, { id, season: 2026 }, mintPlayerIds(summary));
    const { game } = LEAGUE[id];
    assert.deepEqual(
      [describeTeam(box.away), describeTeam(box.home)],
      [describeLeagueTeam(game.awayTeam), describeLeagueTeam(game.homeTeam)],
      id,
    );
    assert.deepEqual(
      [box.state, box.period, box.leadChanges, box.timesTied],
      [
        "final",
        game.period,
        game.homeTeam.statistics.leadChanges,
        game.homeTeam.statistics.timesTied,
      ],
      id,
    );
    assert.deepEqual([box.away.timeouts, box.home.timeouts], [null, null]);
  }
});

/**
 * Each player who played in the league's box score, by her name, with her line.
 * @param {any} game the league's box score's game
 */
const mapLeagueLines = (game) =>
  new Map(
    [...game.awayTeam.players, ...game.homeTeam.players]
      .filter((player) => player.played === "1")
      .map(({ firstName, familyName, statistics }) => [
        `${firstName} ${familyName}`,
        [statistics.points, statistics.reboundsTotal, statistics.assists, statistics.foulsPersonal],
      ]),
  );

test("each player in ESPN's box score has the line the league gave her", () => {
  for (const [id, { summary }] of Object.entries(ESPN_BOX_SCORES.games)) {
    const box = describeEspnBoxScore(summary, { id, season: 2026 }, mintPlayerIds(summary));
    const players = [...box.away.players, ...box.home.players];
    const lines = mapLeagueLines(LEAGUE[id].game);
    assert.equal(players.length, lines.size, id);
    for (const { firstName, lastName, points, rebounds, assists, fouls } of players)
      assert.deepEqual(
        [points, rebounds, assists, fouls],
        lines.get(`${firstName} ${lastName}`),
        `${id} ${firstName} ${lastName}`,
      );
  }
});

test("each player in ESPN's box score takes the store's id for her ESPN id", () => {
  const { summary } = ESPN_BOX_SCORES.games["1042600112"];
  const playerIds = mintPlayerIds(summary);
  const box = describeEspnBoxScore(summary, { id: "1042600112" }, playerIds);
  const players = listBoxScorePlayers(summary);
  assert.deepEqual(
    [...box.away.players, ...box.home.players].map(({ id, firstName, lastName }) => [
      id,
      firstName,
      lastName,
    ]),
    players.map(({ espnId, firstName, lastName }) => [playerIds.get(espnId), firstName, lastName]),
  );
});

test("a player the store has no id for keeps her line in the box score, with none to open her sheet by", () => {
  const { summary } = ESPN_BOX_SCORES.games["1042600112"];
  const playerIds = mintPlayerIds(summary);
  const [unnamed] = listBoxScorePlayers(summary);
  playerIds.delete(unnamed.espnId);
  const box = describeEspnBoxScore(summary, { id: "1042600112", season: 2026 }, playerIds);
  const line = [...box.away.players, ...box.home.players].find(
    ({ firstName, lastName }) => firstName === unnamed.firstName && lastName === unnamed.lastName,
  );
  assert.equal(line?.id, null);
});

test("ESPN's box score lists each player who played by her ESPN id, name, team and number", () => {
  const players = listBoxScorePlayers(ESPN_BOX_SCORES.games["1042600112"].summary);
  assert.deepEqual(new Set(players.map(({ team }) => team)), new Set(["GSV", "DAL"]));
  assert.deepEqual(
    players.find(({ lastName }) => lastName === "Thornton"),
    { espnId: "2529622", firstName: "Kayla", lastName: "Thornton", team: "GSV", number: "5" },
  );
  assert.equal(players.length, 17);
});

test("ESPN has no box score of a game that hasn't started, or that it hasn't written one for", () => {
  const { summary } = ESPN_BOX_SCORES.games["1042600122"];
  const pre = structuredClone(summary);
  pre.header.competitions[0].status.type = { state: "pre", completed: false };
  const game = { id: "1042600122" };
  assert.equal(describeEspnBoxScore(pre, game, new Map()), null);
  assert.deepEqual(listBoxScorePlayers(pre), []);
  assert.equal(describeEspnBoxScore({ ...summary, boxscore: undefined }, game, new Map()), null);
  assert.deepEqual(listBoxScorePlayers({ ...summary, boxscore: undefined }), []);
  assert.equal(describeEspnBoxScore(null, game, new Map()), null);
});

test("ESPN's box score carries the stored game's facts, whatever its id", () => {
  const [id, { summary }] = Object.entries(ESPN_BOX_SCORES.games)[0];
  const playerIds = mintPlayerIds(summary);
  const playoff = describeEspnBoxScore(summary, { id, season: 2025, round: 4 }, playerIds);
  assert.deepEqual([playoff.id, playoff.season, playoff.round], [id, 2025, 4]);
  const cupFinal = describeEspnBoxScore(summary, { id, season: 2026, isCupFinal: true }, playerIds);
  assert.deepEqual([cupFinal.season, cupFinal.isCupFinal], [2026, true]);
});
