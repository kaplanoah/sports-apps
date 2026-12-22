import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  describeEspnBoxScore,
  listBoxScorePlayers,
} from "../worker/src/adapters/espn-box-score.js";
import { describeGameLogs, describePlayerNumbers } from "../worker/src/adapters/player.js";
import { ESPN_BOX_SCORES, mintPlayerIds } from "./espn-box-score-fixtures.js";
import { describeStoredFinal } from "./player-fixtures.js";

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
        {
          points: statistics.points,
          rebounds: statistics.reboundsTotal,
          assists: statistics.assists,
          fouls: statistics.foulsPersonal,
          stats: {
            fieldGoals: [statistics.fieldGoalsMade, statistics.fieldGoalsAttempted],
            threePointers: [statistics.threePointersMade, statistics.threePointersAttempted],
            freeThrows: [statistics.freeThrowsMade, statistics.freeThrowsAttempted],
            blocks: statistics.blocks,
            turnovers: statistics.turnovers,
          },
        },
      ]),
  );

/**
 * Each player's steals as ESPN's summary counts them, by the store's id for her.
 * ESPN and the league credit a few steals to different players, so her steals are ESPN's own.
 * @param {any} summary ESPN's game summary
 * @param {Map<string, string>} playerIds the store's id for each ESPN id
 */
const mapEspnSteals = (summary, playerIds) =>
  new Map(
    summary.boxscore.players.flatMap((/** @type {any} */ { statistics: [{ keys, athletes }] }) =>
      athletes.map((/** @type {any} */ { athlete, stats }) => [
        playerIds.get(athlete.id),
        Number(stats[keys.indexOf("steals")]),
      ]),
    ),
  );

test("each player in ESPN's box score has the line the league gave her, her shooting, blocks, and turnovers too, and ESPN's steals", () => {
  for (const [id, { summary }] of Object.entries(ESPN_BOX_SCORES.games)) {
    const playerIds = mintPlayerIds(summary);
    const box = describeEspnBoxScore(summary, { id, season: 2026 }, playerIds);
    const players = [...box.away.players, ...box.home.players];
    const lines = mapLeagueLines(LEAGUE[id].game);
    const steals = mapEspnSteals(summary, playerIds);
    assert.equal(players.length, lines.size, id);
    for (const {
      id: playerId,
      firstName,
      lastName,
      points,
      rebounds,
      assists,
      fouls,
      stats,
    } of players) {
      const name = `${firstName} ${lastName}`;
      const { steals: espnSteals, ...counts } = stats;
      assert.deepEqual(
        { points, rebounds, assists, fouls, stats: counts },
        lines.get(name),
        `${id} ${name}`,
      );
      assert.equal(espnSteals, steals.get(playerId), `${id} ${name}`);
    }
  }
});

test("her last game, from the box score the store makes of ESPN's summary, has her shooting, steals, blocks, and turnovers", () => {
  const id = "1042600112";
  const { summary } = ESPN_BOX_SCORES.games[id];
  const playerIds = mintPlayerIds(summary);
  const { game } = describeStoredFinal({
    id,
    start: "2026-09-21T23:00:00Z",
    away: { team: "GSV", score: 0 },
    home: { team: "DAL", score: 0 },
  });
  const box = describeEspnBoxScore(summary, game, playerIds);
  const { logs } = describeGameLogs([game], new Map([[id, box]]));
  const lines = mapLeagueLines(LEAGUE[id].game);
  const steals = mapEspnSteals(summary, playerIds);
  for (const { espnId, firstName, lastName } of listBoxScorePlayers(summary)) {
    const playerId = /** @type {string} */ (playerIds.get(espnId));
    const log = /** @type {any} */ (logs.get(playerId));
    const { lastGame } = describePlayerNumbers({ name: log.name, totals: null, log });
    const { stats } = /** @type {any} */ (lines.get(`${firstName} ${lastName}`));
    assert.deepEqual(
      [
        [lastGame?.fieldGoalsMade, lastGame?.fieldGoalsAttempted],
        [lastGame?.threesMade, lastGame?.threesAttempted],
        [lastGame?.freeThrowsMade, lastGame?.freeThrowsAttempted],
        [lastGame?.steals, lastGame?.blocks, lastGame?.turnovers],
      ],
      [
        stats.fieldGoals,
        stats.threePointers,
        stats.freeThrows,
        [steals.get(playerId), stats.blocks, stats.turnovers],
      ],
      `${firstName} ${lastName}`,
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

test("a box score naming a player ESPN gives no name is refused, before any player is named", () => {
  const nameless = structuredClone(ESPN_BOX_SCORES.games["1042600112"].summary);
  delete nameless.boxscore.players[0].statistics[0].athletes[0].athlete.displayName;
  assert.throws(() => listBoxScorePlayers(nameless), /no name/);
  assert.throws(() => describeEspnBoxScore(nameless, { id: "1042600112" }, new Map()), /no name/);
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
