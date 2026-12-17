import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { LEAGUE_STORE_IDS } from "../../../shared/worker/basketball-season.js";
import { ESPN_VENDOR, readEspnRoster } from "../../../shared/worker/espn-adapter.js";
import { LEAGUE_RECORD_IDS } from "../../../shared/worker/identity.js";
import { describeEspnLeagueRoster, mapEspnPlayers } from "../worker/src/adapters/espn-roster.js";
import { describeRoster } from "../worker/src/adapters/roster.js";

// Every team's roster as ESPN answered it on December 16, and every team's as the league answered
// it on October 13, with the league's list of every player it has had.
const ESPN = JSON.parse(
  readFileSync(`${import.meta.dirname}/fixtures/2026-12-16-espn-rosters.json`, "utf8"),
);
const LEAGUE = JSON.parse(
  readFileSync(`${import.meta.dirname}/fixtures/2026-10-13-every-roster.json`, "utf8"),
);
const NOW = Date.parse(ESPN.recordedAt);
const PLAYER_LIST = LEAGUE.playerList;

/** @param {Record<string, any>} answer */
const listsPlayers = (answer) => (answer.athletes ?? []).length > 0;

/**
 * @param {string} team
 * @param {any} leagueRoster
 */
const describeTeamRoster = (team, leagueRoster) =>
  describeRoster({
    ids: LEAGUE_STORE_IDS,
    team,
    season: 2026,
    leagueRoster,
    playerList: PLAYER_LIST,
    outPlayers: [],
    now: NOW,
    onPlayerFailure: (error) => {
      throw error;
    },
  });

/** @param {any} roster @param {object} [reads] */
const mapPlayers = (roster, reads) =>
  mapEspnPlayers(roster, {
    playerList: PLAYER_LIST,
    kept: null,
    lookup: null,
    recordIds: LEAGUE_RECORD_IDS,
    ...reads,
  });

/** @param {string} birthday as YYYY-MM-DD */
function measureAge(birthday) {
  const [year, month, day] = birthday.split("-").map(Number);
  const today = new Date(NOW);
  const hasHad =
    today.getUTCMonth() + 1 > month ||
    (today.getUTCMonth() + 1 === month && today.getUTCDate() >= day);
  return today.getUTCFullYear() - year - (hasHad ? 0 : 1);
}

test("ESPN's roster of a team that lists no one reads as a roster of no one", () => {
  const empty = Object.entries(ESPN.rosters).filter(([, answer]) => !listsPlayers(answer));
  assert.ok(empty.length > 0);
  for (const [, answer] of empty) assert.deepEqual(readEspnRoster(answer).players, []);
});

test("every player on ESPN's rosters takes the id the league's roster has for her, but where the league's list hasn't caught up with her signing", async () => {
  const unmapped = [];
  for (const [key, answer] of Object.entries(ESPN.rosters)) {
    if (!listsPlayers(answer)) continue;
    const team = key.split(":")[0];
    const roster = readEspnRoster(answer);
    const ids = await mapPlayers(roster).catch((error) => {
      unmapped.push(`${team}: ${error.message}`);
      return null;
    });
    if (!ids) continue;
    const listed = new Set(
      describeTeamRoster(team, LEAGUE.rosters[key]).players.map((player) => player.id),
    );
    for (const id of ids) assert.ok(listed.has(id), `${team}'s ${id}`);
  }
  assert.deepEqual(unmapped, ["MIN: A player has no league id"]);
});

test("ESPN's roster, written as the league writes its own, reads as ESPN has it", async () => {
  for (const [key, answer] of Object.entries(ESPN.rosters)) {
    if (!listsPlayers(answer)) continue;
    const team = key.split(":")[0];
    const roster = readEspnRoster(answer);
    const ids = await mapPlayers(roster).catch(() => null);
    if (!ids) continue;
    const described = describeTeamRoster(team, describeEspnLeagueRoster(roster, ids));
    assert.equal(described.coach, roster.coach, `${team}'s coach`);
    for (const [index, player] of roster.players.entries()) {
      const shown = described.players[index];
      assert.equal(shown.id, ids[index]);
      assert.equal(shown.number, player.jersey);
      assert.equal(shown.position, player.position);
      assert.equal(
        shown.height,
        player.inches ? `${Math.floor(player.inches / 12)}'${player.inches % 12}"` : null,
        `${player.displayName}'s height`,
      );
      assert.equal(
        shown.age,
        player.birthday ? measureAge(player.birthday) : null,
        `${player.displayName}'s age`,
      );
    }
  }
});

/** A team whose recorded ESPN roster maps whole, and that roster. */
function readMappedRoster() {
  return readEspnRoster(ESPN.rosters["ATL:2026"]);
}

test("a name two of the league's players share takes the one the team's saved roster holds, and no one without it", async () => {
  const roster = readMappedRoster();
  const ids = await mapPlayers(roster);
  const listTable = PLAYER_LIST.resultSets.find(
    (/** @type {any} */ table) => table.name === "PlayerIndex",
  );
  const idColumn = listTable.headers.indexOf("PERSON_ID");
  const namesake = structuredClone(
    listTable.rowSet.find((/** @type {any[]} */ row) => String(row[idColumn]) === ids[0]),
  );
  namesake[idColumn] = 999999999;
  const playerList = structuredClone(PLAYER_LIST);
  playerList.resultSets
    .find((/** @type {any} */ table) => table.name === "PlayerIndex")
    .rowSet.push(namesake);
  const kept = describeTeamRoster("ATL", LEAGUE.rosters["ATL:2026"]);

  await assert.rejects(mapPlayers(roster, { playerList }), /A player has no league id/);
  assert.deepEqual(await mapPlayers(roster, { playerList, kept }), ids);
});

test("ESPN's association with a player names her league id over her name, while the league lists it", async () => {
  const roster = readMappedRoster();
  const ids = await mapPlayers(roster);
  const renamed = {
    ...roster,
    players: roster.players.map((player, index) =>
      index === 0 ? { ...player, firstName: "Someone", lastName: "Unlisted" } : player,
    ),
  };
  /** @param {string} internalId */
  const guardFirst = (internalId) => ({
    /** @param {string} type @param {string} vendor @param {string} espnId */
    readEligible: async (type, vendor, espnId) =>
      type === "player" && vendor === ESPN_VENDOR && espnId === roster.players[0].id
        ? { internalId }
        : null,
  });

  await assert.rejects(mapPlayers(renamed), /A player has no league id/);
  assert.deepEqual(await mapPlayers(renamed, { lookup: guardFirst(ids[0]) }), ids);
  assert.deepEqual(await mapPlayers(roster, { lookup: guardFirst("999999999") }), ids);
  await assert.rejects(
    mapPlayers(renamed, { lookup: guardFirst("999999999") }),
    /A player has no league id/,
  );
});

test("two of ESPN's players that would take one league id stand in for no one", async () => {
  const roster = readMappedRoster();
  const twice = {
    ...roster,
    players: [...roster.players, { ...roster.players[0], id: "999999999" }],
  };

  await assert.rejects(mapPlayers(twice), /Two players share a league id/);
});
