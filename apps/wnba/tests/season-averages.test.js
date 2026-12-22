import test from "node:test";
import assert from "node:assert/strict";
import { readEspnPlayerStats } from "../../../shared/worker/espn-adapter.js";
import {
  FULL_SEASON_GAMES,
  describeRanks,
  describeRegularSeason,
  listSeasonTotals,
} from "../worker/src/adapters/player.js";
import { describeAverages, listLeaders } from "../worker/src/season-averages.js";
import { listTeamCodes } from "../page/js/teams.js";
import { ESPN_TOTALS } from "./player-fixtures.js";

const SEASON_TEAMS = listTeamCodes(2026);

/**
 * Every player's 2026 regular season as the job keeps it, by ESPN's id for her.
 * @param {(totals: Record<string, any>, player: any) => Record<string, any>} [change]
 */
const listSeasonPlayers = (change = (totals) => totals) =>
  listSeasonTotals(readEspnPlayerStats(ESPN_TOTALS.totals[2026]).players, (espnId) => espnId).map(
    (player) => ({ ...player, totals: change(player.totals, player) }),
  );

/**
 * @param {any} averages
 * @param {string} lastName
 */
const findPlayer = (averages, lastName) =>
  averages.find((/** @type {any} */ player) => player.lastName === lastName);

test("every player who has played has her averages a game, worked out from her season's totals", () => {
  const players = listSeasonPlayers();
  const averages = describeAverages(players);
  const stewart = findPlayer(averages, "Stewart");

  assert.equal(averages.length, players.filter(({ totals }) => totals.GP > 0).length);
  assert.deepEqual(
    {
      ...stewart,
      minutes: stewart.minutes.toFixed(1),
      points: stewart.points.toFixed(1),
      rebounds: stewart.rebounds.toFixed(1),
      assists: stewart.assists.toFixed(1),
      fieldGoalShare: stewart.fieldGoalShare.toFixed(3),
    },
    {
      team: "NYL",
      id: "2998928",
      firstName: "Breanna",
      lastName: "Stewart",
      games: 42,
      minutes: "33.0",
      points: "20.8",
      rebounds: "8.3",
      assists: "3.3",
      fieldGoalShare: "0.474",
    },
  );
});

test("each team's five leading scorers are those with the most points a game who played most of its games", () => {
  const leaders = listLeaders(describeAverages(listSeasonPlayers()), SEASON_TEAMS);

  assert.equal(leaders.length, 75);
  assert.deepEqual(
    leaders.filter((leader) => leader.team === "IND").map((leader) => leader.lastName),
    ["Mitchell", "Clark", "Boston", "Cunningham", "Billings"],
  );
  assert.equal(leaders.find((leader) => leader.team === "LVA")?.lastName, "Wilson");

  const fewGames = listSeasonPlayers((totals, player) =>
    player.lastName === "Mitchell" && player.firstName === "Kelsey"
      ? { ...totals, GP: 10, PTS: Math.round((totals.PTS / totals.GP) * 10) }
      : totals,
  );
  const withoutMitchell = listLeaders(describeAverages(fewGames), SEASON_TEAMS);
  assert.ok(!withoutMitchell.some((leader) => leader.lastName === "Mitchell"));
  assert.equal(withoutMitchell.filter((leader) => leader.team === "IND").length, 5);
});

test("every player's averages on her team's Roster are the ones her sheet shows, from the same totals", () => {
  const players = listSeasonPlayers();
  const ranks = describeRanks(
    players.map(({ totals }) => totals),
    FULL_SEASON_GAMES,
  );
  const averages = describeAverages(players);

  for (const { id, totals } of players.filter((player) => player.totals.GP > 0)) {
    const kept = averages.find((player) => player.id === id);
    const sheet = /** @type {any} */ (describeRegularSeason(totals, ranks));
    const { minutes, points, rebounds, assists } = /** @type {any} */ (kept);
    assert.deepEqual({ minutes, points, rebounds, assists }, sheet.averages);
    const shooting = sheet.stats.find((/** @type {any} */ stat) => stat.key === "fieldGoalShare");
    assert.equal(kept?.fieldGoalShare, shooting.value);
  }
});

test("a season with no totals has no averages and no leaders", () => {
  assert.deepEqual(describeAverages([]), []);
  assert.deepEqual(listLeaders([], SEASON_TEAMS), []);
});

test("only the season's teams have leading scorers", () => {
  const leaders = listLeaders(describeAverages(listSeasonPlayers()), ["NYL", "IND"]);
  assert.deepEqual([...new Set(leaders.map((leader) => leader.team))], ["NYL", "IND"]);
});
