import test from "node:test";
import assert from "node:assert/strict";
import { BACKGROUND_JOBS } from "../page/js/background-jobs.js";
import { describeEspnBoxScore } from "../worker/src/adapters/espn-box-score.js";
import { nameScoreboardRequest, nameSummaryRequest } from "../worker/src/adapters/lead.js";
import { SeasonStore } from "../worker/src/store.js";
import { createDeferred } from "../../../tests/deferred.js";
import { createDurableObjectContext } from "../../../tests/durable-object-context.js";
import { ESPN_MONTH_READ_MS } from "../../../shared/worker/espn-months.js";
import { FAILED_FEED_WAIT_MS } from "../../../shared/worker/feed-keeper.js";
import { createLeagueStore, listSavedGameIds } from "../../../tests/espn-store.js";
import { isMintedId, nameSchedulePath, nameSeasonPath } from "../../../shared/page/store-path.js";
import { buildSeason, rewindSeason, SEASON } from "./espn-fake.js";
import { ESPN_WNBA } from "./espn-league.js";
import {
  ESPN_BOX_SCORES,
  readLiveSummary,
  readServedPlayerIds,
} from "./espn-box-score-fixtures.js";

const AFTER_SEASON = Date.parse("2026-12-20T12:00Z");
const AFTER_FINALS_GAME_5 = Date.parse("2026-10-28T12:00Z");
const FINALS_GAME_6_START = Date.parse("2026-10-29T16:30Z");
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

for (const withHistory of [false, true]) {
  test(`${withHistory ? "active" : "idle"} history reports only background work that ran to Diagnostics`, async () => {
    const { ctx, stored } = createDurableObjectContext();
    const now = Date.parse("2026-09-30T20:00:00Z");
    const store = new SeasonStore(
      ctx,
      {},
      {
        fetchImpl: async () => new Response("", { status: 503 }),
        createLoadSnapshot: () => async () => {
          throw new Error("ESPN didn't answer");
        },
        now: () => now,
      },
    );

    await store.startDueJobs(now);
    await Promise.all(store.jobRuns.values());
    if (withHistory) {
      await store.docs.write("live/current", { season: 2026 });
      await store.docs.write("seasons/2025", { year: 2025, games: [], series: [], slate: null });
    }
    store.startHistory(0, store.alarmGeneration);
    await store.historyRun;

    const saved = [...stored.keys()].filter((key) => key.endsWith("/status"));
    assert.deepEqual(
      saved.sort(),
      BACKGROUND_JOBS.filter((name) => withHistory || !name.endsWith("-history"))
        .map((name) => `${name}/status`)
        .sort(),
    );
  });
}

test("a month listing a game the store can't read keeps that game as saved, says why, and recovers", async () => {
  const { store, clock, stored, espn } = createLeagueStore(ESPN_WNBA, AFTER_FINALS_GAME_5, {
    months: rewindSeason(AFTER_FINALS_GAME_5),
  });
  await store.updateSeason();
  const listGameIds = () =>
    [nameSeasonPath(2026), nameSchedulePath(2026)].map((key) => listSavedGameIds(stored.get(key)));
  const before = listGameIds();
  espn.months["202610"].events[0].competitions[0].date = "private-payload";
  clock.now += ESPN_MONTH_READ_MS;

  await store.updateSeason();

  assert.deepEqual(listGameIds(), before);
  const { failing } = stored.get("live/feeds");
  assert.deepEqual(Object.keys(failing), ["months"]);
  assert.match(failing.months.reason, /1 game the store couldn't read/);
  assert.doesNotMatch(JSON.stringify(stored.get("live/feeds")), /private-payload/);

  espn.months["202610"] = structuredClone(rewindSeason(AFTER_FINALS_GAME_5)["202610"]);
  clock.now += ESPN_MONTH_READ_MS;
  await store.updateSeason();

  assert.deepEqual(listGameIds(), before);
  assert.deepEqual(stored.get("live/feeds").failing, {});
});

test("a month listing a season game with a team the app doesn't know says so in the feeds that are failing", async () => {
  const { store, stored, espn } = createLeagueStore(ESPN_WNBA, AFTER_FINALS_GAME_5, {
    months: rewindSeason(AFTER_FINALS_GAME_5),
  });
  const [side] = espn.months["202610"].events[0].competitions[0].competitors;
  side.id = "99";
  side.team.id = "99";

  await store.updateSeason();

  const { failing } = stored.get("live/feeds");
  assert.deepEqual(Object.keys(failing), ["months"]);
  assert.match(failing.months.reason, /1 game the store couldn't read/);
});

test("the store saves the playoff games it reminds of from ESPN's season, leaving out a game only if needed", async () => {
  const { store, stored } = createLeagueStore(ESPN_WNBA, AFTER_FINALS_GAME_5, {
    months: rewindSeason(AFTER_FINALS_GAME_5),
  });

  await store.updateSeason();

  const facts = stored.get("push:reminder-games");
  assert.deepEqual(
    facts.games.map(({ season, start, away, home }) => ({ season, start, away, home })),
    [{ season: 2026, start: FINALS_GAME_6_START, away: "Valkyries", home: "Dream" }],
  );
  assert.ok(facts.games.every((game) => isMintedId("game", game.id)));
});

test("a reminder verification that can't read ESPN keeps what the last update saved", async () => {
  const { store, stored, espn, clock } = createLeagueStore(ESPN_WNBA, AFTER_FINALS_GAME_5, {
    months: rewindSeason(AFTER_FINALS_GAME_5),
  });
  await store.updateSeason();
  const listDocuments = () =>
    [...stored].filter(([key]) => /^(seasons|schedules|live)\//.test(key));
  const saved = structuredClone(listDocuments());
  clock.now += 60_000;
  espn.failing.add("month");

  await store.verifyReminderGames();

  assert.deepEqual(listDocuments(), saved);
  assert.equal(stored.get("push:reminder-games").verifiedAt, null);
});

test("a reminder verification reads ESPN afresh and confirms the games", async () => {
  const { store, stored, espn, clock } = createLeagueStore(ESPN_WNBA, AFTER_FINALS_GAME_5, {
    months: rewindSeason(AFTER_FINALS_GAME_5),
  });
  await store.updateSeason();
  clock.now += 60_000;
  espn.requests.length = 0;

  await store.verifyReminderGames();

  assert.ok(espn.requests.includes("month 202610"));
  assert.equal(stored.get("push:reminder-games").verifiedAt, clock.now);
});

/** @param {any} answer ESPN's standings, whose first row's wins it makes unreadable */
function corruptStandings(answer) {
  const table = answer.standings ?? answer.children[0].standings;
  table.entries[0].stats.find((/** @type {any} */ stat) => stat.name === "wins").displayValue =
    "private-payload";
}

const STANDINGS_FAILURES = {
  /** @param {import("../../../tests/espn-store.js").FakeEspn} espn @param {string} kind */
  unanswered: (espn, kind) => espn.failing.add(kind),
  /** @param {import("../../../tests/espn-store.js").FakeEspn} espn @param {string} kind */
  unreadable: (espn, kind) =>
    corruptStandings(kind === "standings" ? espn.standings : espn.leagueStandings),
};

test("failed standings retry on the store's schedule, keep what was saved, and recover across restarts", async (t) => {
  for (const [kind, feed] of [
    ["standings", "standings"],
    ["league-standings", "leagueStandings"],
  ])
    for (const [failure, fail] of Object.entries(STANDINGS_FAILURES))
      await t.test(`${feed} ${failure}`, async () => {
        const { store, restartStore, espn, clock, stored } = createLeagueStore(
          ESPN_WNBA,
          AFTER_SEASON,
        );
        const firstDelay = (await store.updateSeasonWhenDue(clock.now)) - clock.now;
        const saved = structuredClone(stored.get(nameSeasonPath(2026)));
        clock.now += DAY_MS;
        fail(espn, kind);
        const failedAt = clock.now;
        const count = () =>
          espn.requests.filter((request) => request.startsWith(`${kind} `)).length;

        assert.equal(await store.updateSeasonWhenDue(clock.now), failedAt + FAILED_FEED_WAIT_MS);
        assert.deepEqual(Object.keys(stored.get("live/feeds").failing), [feed]);
        assert.doesNotMatch(JSON.stringify(stored.get("live/feeds")), /private-payload/);
        assert.deepEqual(stored.get(nameSeasonPath(2026)).standings, saved.standings);
        const failedReads = count();
        clock.now += FAILED_FEED_WAIT_MS - 1;
        await restartStore().updateSeasonWhenDue(clock.now);
        assert.equal(count(), failedReads);
        clock.now += 1;
        assert.equal(
          await restartStore().updateSeasonWhenDue(clock.now),
          clock.now + FAILED_FEED_WAIT_MS,
        );
        assert.equal(count(), failedReads + 1);
        assert.equal(
          stored.get("live/feeds").failing[feed].since,
          new Date(failedAt).toISOString(),
        );

        espn.failing.clear();
        espn.standings = structuredClone(SEASON.standings.conferences);
        espn.leagueStandings = structuredClone(SEASON.standings.league);
        clock.now += FAILED_FEED_WAIT_MS;
        assert.equal(await restartStore().updateSeasonWhenDue(clock.now), clock.now + firstDelay);
        assert.deepEqual(stored.get("live/feeds").failing, {});
        assert.equal(count(), failedReads + 2);
      });
});

test("feed deadlines preserve faster live polling and do not turn unrelated failures into retries", async () => {
  const now = AFTER_FINALS_GAME_5;
  const snapshot = buildSeason({ months: Object.values(rewindSeason(now)) }, { now });
  for (const { games, failures, nextReadAt, delay } of [
    { games: [], failures: {}, delay: DAY_MS },
    { games: [], failures: { days: "idle" }, delay: DAY_MS },
    {
      games: [],
      failures: { standings: "down" },
      nextReadAt: now + FAILED_FEED_WAIT_MS,
      delay: FAILED_FEED_WAIT_MS,
    },
    {
      games: [{ ...snapshot.games[0], state: "live", period: 3, clock: "6:00" }],
      failures: { standings: "down" },
      nextReadAt: now + FAILED_FEED_WAIT_MS,
      delay: 15 * 1000,
    },
    {
      games: [{ ...snapshot.games[0], state: "live", period: 4, clock: "4:00" }],
      failures: { months: "down" },
      nextReadAt: now + FAILED_FEED_WAIT_MS,
      delay: 5 * 1000,
    },
  ]) {
    const { ctx } = createDurableObjectContext();
    const store = new SeasonStore(
      ctx,
      {},
      {
        now: () => now,
        createLoadSnapshot: () => async () => ({
          ...snapshot,
          games,
          nearestGames: [],
          failures,
          nextReadAt,
        }),
      },
    );
    assert.equal(await store.updateSeason(), delay);
  }
});

/**
 * The store with a page watching a live game, whose feeds answer through the store's injected
 * fetch while the global fetch fails the test that uses it.
 * @param {import("node:test").TestContext} context
 * @param {(url: string) => Response} answer
 */
function createWatchingStore(context, answer) {
  const gameId = "1042600112";
  const { game } = ESPN_BOX_SCORES.games[gameId];
  const snapshot = /** @type {any} */ ({
    games: [
      {
        id: gameId,
        season: 2026,
        isCupFinal: false,
        state: "live",
        away: { team: game.away },
        home: { team: game.home },
        start: game.start,
      },
    ],
    nearestGames: [],
  });
  const globalFetch = context.mock.method(globalThis, "fetch", async () => {
    throw new Error("the global fetch was used");
  });
  /** @type {string[]} */
  const requests = [];
  const { ctx } = createDurableObjectContext();
  const store = new SeasonStore(
    ctx,
    {},
    {
      fetchImpl: async (url) => {
        requests.push(url);
        return answer(url);
      },
    },
  );
  ctx.acceptWebSocket({ deserializeAttachment: () => ({ watching: [`games/${gameId}`] }) });
  return { store, snapshot, requests, globalFetch, gameId };
}

test("the store reads a watched game's details through the fetch it was given", async (context) => {
  const liveSummary = readLiveSummary("1042600112");
  const { game, eventId, scoreboard } = ESPN_BOX_SCORES.games["1042600112"];
  /** @type {Record<string, any>} */
  const answers = {
    [nameScoreboardRequest(game.start)]: scoreboard,
    [nameSummaryRequest(eventId)]: liveSummary,
  };
  const { store, snapshot, requests, globalFetch, gameId } = createWatchingStore(context, (url) =>
    url in answers ? Response.json(answers[url]) : new Response("", { status: 503 }),
  );
  await store.refreshWatchedDetails(snapshot);
  assert.ok(requests.includes(nameSummaryRequest(eventId)));
  assert.equal(globalFetch.mock.callCount(), 0);
  const { boxScore } = await store.docs.read(`games/${gameId}`);
  assert.deepEqual(
    boxScore,
    describeEspnBoxScore(
      liveSummary,
      { id: gameId, season: 2026, isCupFinal: false },
      readServedPlayerIds(liveSummary, boxScore),
    ),
  );
});

test("the store keeps a watched game's saved details when the fetch it was given fails", async (context) => {
  const { store, snapshot, requests, globalFetch, gameId } = createWatchingStore(
    context,
    () => new Response("", { status: 503 }),
  );
  const saved = { boxScore: { state: "live" }, lead: { periods: 1 } };
  await store.updateDoc(`games/${gameId}`, () => saved);
  await store.refreshWatchedDetails(snapshot);
  assert.ok(requests.length > 0);
  assert.ok(requests.every((url) => new URL(url).hostname === "site.api.espn.com"));
  assert.equal(globalFetch.mock.callCount(), 0);
  const { boxScore, lead } = await store.docs.read(`games/${gameId}`);
  assert.deepEqual({ boxScore, lead }, saved);
});

test("a watched game's slow read keeps the box score it read and a lead saved while it ran", async () => {
  const { promise: started, resolve: announceRead } = createDeferred();
  const { promise: held, resolve: releaseRead } = createDeferred();
  const { store, stored } = createLeagueStore(ESPN_WNBA, AFTER_SEASON, {
    loadDetails: async (id, snapshot, kept) => {
      announceRead();
      await held;
      return { ...kept, boxScore: { state: "live 2" } };
    },
  });
  const key = "games/g_0123456789ab";
  await store.updateDoc(key, () => ({ boxScore: { state: "live" }, lead: { periods: 1 } }));

  const refreshing = store.refreshDetails("g_0123456789ab", null);
  await started;
  await store.updateDoc(key, (latest) => ({ ...latest, lead: { periods: 2 } }));
  releaseRead();
  await refreshing;

  assert.deepEqual(stored.get(key).boxScore, { state: "live 2" });
  assert.deepEqual(stored.get(key).lead, { periods: 2 });
});
