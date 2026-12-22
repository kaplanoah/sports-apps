import test from "node:test";
import assert from "node:assert/strict";
import { createDurableObjectContext } from "./durable-object-context.js";
import { createLeagueIdentities, createLeagueStore, listSavedGameIds } from "./espn-store.js";
import { ESPN_NBA } from "../apps/nba/tests/espn-league.js";
import { ESPN_WNBA } from "../apps/wnba/tests/espn-league.js";
import { ESPN_VENDOR } from "../shared/worker/espn-adapter.js";
import { ESPN_MONTH_READ_MS } from "../shared/worker/espn-months.js";
import { isMintedId, nameSchedulePath, nameSeasonPath } from "../shared/page/store-path.js";

const HOUR_MS = 60 * 60 * 1000;

const ESPN_LEAGUES = [ESPN_NBA, ESPN_WNBA];

/**
 * The league's shared season loader, on a clock stopped at `now`.
 * @param {import("./espn-store.js").EspnLeague} espnLeague
 * @param {import("./espn-store.js").FakeEspn} espn
 * @param {number} now
 * @param {object} [options]
 * @param {any} [options.storage] the Durable Object's storage, which the store's identities share
 */
function createLoader(
  espnLeague,
  espn,
  now,
  { storage = createDurableObjectContext().ctx.storage } = {},
) {
  return espnLeague.league.createSnapshotLoader({
    fetchImpl: espn.fetchImpl,
    now: () => now,
    storage,
    identityLookup: createLeagueIdentities(espnLeague, storage),
  });
}

/**
 * Each request for a month of a season, as the stand-in for ESPN notes it.
 * @param {import("./espn-store.js").EspnLeague} espnLeague
 * @param {number} season
 */
const listMonthRequests = (espnLeague, season) =>
  espnLeague.listSeasonMonths(season).map((month) => `month ${month}`);

/**
 * The requests for the recorded season's standings, one for each of ESPN's tables the league reads.
 * @param {import("./espn-store.js").EspnLeague} espnLeague
 */
const listStandingsRequests = (espnLeague) =>
  Object.keys(espnLeague.standingsTables).map((table) => `${table} ${espnLeague.espnYear}`);

/** @param {import("./espn-store.js").FakeEspn} espn */
const listOtherRequests = (espn) =>
  espn.requests.filter((request) => !request.startsWith("month ")).toSorted();

/**
 * ESPN's scoreboard of the month of the next season's first game, with that game in it.
 * @param {import("./espn-store.js").EspnLeague} espnLeague
 * @param {{ score?: [string, string] }} [options]
 */
function createNextSeasonMonth(espnLeague, options) {
  const { start } = espnLeague.nextSeason;
  const month = start.slice(0, 7).replace("-", "");
  return { [month]: espnLeague.createMonth("401900001", start, options) };
}

/**
 * The game ids in each season and schedule document the store saved.
 * @param {Map<string, any>} stored
 */
const listStoredGameIds = (stored) =>
  [...stored]
    .filter(([key]) => /^(seasons|schedules)\//.test(key))
    .map(([key, document]) => [key, listSavedGameIds(document)]);

for (const espnLeague of ESPN_LEAGUES) {
  const { name, league, season, nextSeason, counts } = espnLeague;

  test(`${name}: a season ESPN doesn't list yet reads only its months, and names no games`, async () => {
    const espn = espnLeague.createFakeEspn({ months: {} });
    const loader = createLoader(espnLeague, espn, espnLeague.afterSeason);
    const snapshot = await loader.loadSnapshot(nextSeason.season);
    assert.equal(snapshot.listsSeason, false);
    assert.deepEqual(snapshot.schedule, []);
    assert.deepEqual(snapshot.missing, []);
    assert.deepEqual(
      espn.requests.toSorted(),
      listMonthRequests(espnLeague, nextSeason.season).toSorted(),
    );
  });

  test(`${name}: a season under way reads yesterday's and today's scoreboards, and each standings table`, async () => {
    const espn = espnLeague.createFakeEspn();
    const snapshot = await createLoader(espnLeague, espn, espnLeague.duringFinals).loadSnapshot(
      season,
    );
    assert.equal(snapshot.listsSeason, true);
    assert.deepEqual(snapshot.missing, []);
    assert.deepEqual(snapshot.failures, {});
    assert.equal(snapshot.standings.length, counts.standings);
    assert.deepEqual(
      listOtherRequests(espn),
      [
        ...espnLeague.finalsDays.map((day) => `day ${day}`),
        ...listStandingsRequests(espnLeague),
      ].toSorted(),
    );
  });

  test(`${name}: a day ESPN doesn't answer for leaves the season to its months, and says why`, async () => {
    const espn = espnLeague.createFakeEspn();
    espn.failing.add("day");
    const snapshot = await createLoader(espnLeague, espn, espnLeague.duringFinals).loadSnapshot(
      season,
    );
    assert.equal(snapshot.series.length, counts.series);
    assert.deepEqual(snapshot.missing, []);
    assert.match(snapshot.failures.days, /503/);
  });

  test(`${name}: a day ESPN doesn't answer for leaves the other day's scoreboard to count`, async () => {
    const [yesterday, today] = espnLeague.finalsDays;
    const start = `${today.slice(0, 4)}-${today.slice(4, 6)}-${today.slice(6)}T23:30Z`;
    const espn = espnLeague.createFakeEspn({
      months: { [today.slice(0, 6)]: espnLeague.createMonth("401900001", start) },
    });
    espn.days[today] = espnLeague.createMonth("401900001", start, { score: ["101", "99"] });
    espn.failing.add(`day ${yesterday}`);
    const evening = Date.parse(start) + 2.5 * HOUR_MS;
    const snapshot = await createLoader(espnLeague, espn, evening).loadSnapshot(season);
    assert.deepEqual(
      snapshot.schedule.map((/** @type {any} */ game) => game.state),
      ["final"],
    );
    assert.match(snapshot.failures.days, /503/);
  });

  for (const [table, failure] of Object.entries(espnLeague.standingsTables)) {
    test(`${name}: standings without ESPN's ${table} table are missing, and say why`, async () => {
      const espn = espnLeague.createFakeEspn();
      espn.failing.add(table);
      const snapshot = await createLoader(espnLeague, espn, espnLeague.duringFinals).loadSnapshot(
        season,
      );
      assert.deepEqual(snapshot.standings, []);
      assert.deepEqual(snapshot.missing, ["standings"]);
      assert.match(snapshot.failures[failure], /503/);
    });
  }

  test(`${name}: ESPN's standings of the season before don't stand for a season under way`, async () => {
    const espn = espnLeague.createFakeEspn({
      months: createNextSeasonMonth(espnLeague, { score: ["101", "99"] }),
    });
    const morning = Date.parse(nextSeason.start) + 12 * HOUR_MS;
    const snapshot = await createLoader(espnLeague, espn, morning).loadSnapshot(nextSeason.season);
    assert.deepEqual(snapshot.standings, []);
    assert.deepEqual(snapshot.missing, ["standings"]);
    assert.match(snapshot.failures.standings, new RegExp(`${nextSeason.season} season`));
  });

  test(`${name}: a season none of whose games has started asks for no standings, and misses none`, async () => {
    const espn = espnLeague.createFakeEspn({ months: createNextSeasonMonth(espnLeague) });
    const loader = createLoader(espnLeague, espn, espnLeague.afterSeason);
    const snapshot = await loader.loadSnapshot(nextSeason.season);
    assert.equal(snapshot.listsSeason, true);
    assert.deepEqual(snapshot.missing, []);
    assert.ok(espn.requests.every((request) => !request.includes("standings")));
  });

  test(`${name}: a season whose months ESPN doesn't answer for leaves the season before current`, async () => {
    const espn = espnLeague.createFakeEspn();
    for (const month of espnLeague.listSeasonMonths(nextSeason.season))
      espn.failing.add(`month ${month}`);
    const loader = createLoader(espnLeague, espn, espnLeague.afterSeason);
    const snapshot = await league.loadCurrentSnapshot(loader.loadSnapshot, espnLeague.afterSeason);
    assert.equal(snapshot.season, season);
    assert.equal(snapshot.listsSeason, true);
  });

  test(`${name}: a season game with a team the league doesn't know counts as one the store can't read, and a preseason game doesn't`, async () => {
    /** @param {number} seasonType ESPN's number for the part of the season */
    const readMonthsFailure = async (seasonType) => {
      const months = createNextSeasonMonth(espnLeague);
      const [event] = Object.values(months)[0].events;
      event.season.type = seasonType;
      event.competitions[0].competitors[0].id = "999999";
      const espn = espnLeague.createFakeEspn({ months });
      const loader = createLoader(espnLeague, espn, espnLeague.afterSeason);
      return (await loader.loadSnapshot(nextSeason.season)).failures.months;
    };
    assert.match(await readMonthsFailure(2), /1 game the store couldn't read/);
    assert.equal(await readMonthsFailure(1), undefined);
  });

  test(`${name}: loaders sharing the store's identities name each game alike, even loading at once`, async () => {
    const { storage } = createDurableObjectContext().ctx;
    const [first, second] = await Promise.all(
      [espnLeague.createFakeEspn(), espnLeague.createFakeEspn()].map((espn) =>
        createLoader(espnLeague, espn, espnLeague.duringFinals, { storage }).loadSnapshot(season),
      ),
    );
    const ids = first.schedule.map((/** @type {any} */ game) => game.id);
    assert.equal(new Set(ids).size, ids.length);
    assert.deepEqual(
      second.schedule.map((/** @type {any} */ game) => game.id),
      ids,
    );
  });

  test(`${name}: a loader without the store's identities can't name the season's games`, async () => {
    const loader = league.createSnapshotLoader({
      fetchImpl: espnLeague.createFakeEspn().fetchImpl,
      now: () => espnLeague.duringFinals,
    });
    await assert.rejects(loader.loadSnapshot(season), /identities/);
  });

  test(`${name}: the store saves the season ESPN lists, each game by an id of the store's own, while the next one isn't listed`, async () => {
    const { store, espn } = createLeagueStore(espnLeague, espnLeague.afterSeason);

    await store.updateSeason();

    assert.deepEqual(await store.docs.read("live/current"), { season });
    const record = await store.docs.read(nameSeasonPath(season));
    assert.equal(record.series.length, counts.series);
    assert.equal(record.standings.length, counts.standings);
    assert.ok(record.games.length > 0);
    assert.ok(record.games.every((/** @type {any} */ game) => isMintedId("game", game.id)));
    const schedule = await store.docs.read(nameSchedulePath(season));
    assert.equal(schedule.games.length, counts.schedule);
    assert.ok(schedule.games.every((/** @type {any} */ game) => isMintedId("game", game.id)));
    assert.equal((await store.docs.read("live/status")).error, "");
    assert.deepEqual(
      espn.requests.toSorted(),
      [
        ...listMonthRequests(espnLeague, season),
        ...listMonthRequests(espnLeague, nextSeason.season),
        ...listStandingsRequests(espnLeague),
      ].toSorted(),
    );
  });

  test(`${name}: the next season is current once ESPN lists its games, before any is played, and asks for no standings`, async () => {
    const { store, espn, clock } = createLeagueStore(espnLeague, espnLeague.afterSeason);
    await store.updateSeason();
    Object.assign(espn.months, createNextSeasonMonth(espnLeague));
    clock.now += ESPN_MONTH_READ_MS;
    espn.requests.length = 0;

    await store.updateSeason();

    assert.deepEqual(await store.docs.read("live/current"), { season: nextSeason.season });
    const schedule = await store.docs.read(nameSchedulePath(nextSeason.season));
    assert.deepEqual(
      schedule.games.map((/** @type {any} */ game) => [
        isMintedId("game", game.id),
        game.away.team,
        game.home.team,
        game.state,
      ]),
      [[true, nextSeason.away, nextSeason.home, "pre"]],
    );
    assert.equal((await store.docs.read("live/status")).error, "");
    assert.ok(espn.requests.every((request) => !request.includes("standings")));
  });

  test(`${name}: a game keeps the store's id for it in the season and its schedule from one update to the next`, async () => {
    const { store, clock, stored } = createLeagueStore(espnLeague, espnLeague.duringFinals, {
      months: espnLeague.rewindSeason(espnLeague.duringFinals),
    });
    await store.updateSeason();
    const before = listStoredGameIds(stored);
    const ids = new Set(before.flatMap(([, gameIds]) => gameIds));
    const vendorIds = await Promise.all(
      [...ids].map((id) => store.identities.lookup.readVendorId("game", ESPN_VENDOR, id)),
    );
    clock.now += ESPN_MONTH_READ_MS;

    await store.updateSeason();

    assert.deepEqual(
      before.map(([key]) => key),
      [nameSeasonPath(season), nameSchedulePath(season)],
    );
    assert.ok(ids.size > counts.series);
    assert.ok([...ids].every((id) => isMintedId("game", id)));
    assert.ok(vendorIds.every((vendorId) => typeof vendorId === "string"));
    assert.deepEqual(listStoredGameIds(stored), before);
  });
}
