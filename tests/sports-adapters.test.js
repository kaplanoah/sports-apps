import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { MLB_API, buildSnapshot, listMlbRequests } from "../apps/mlb/worker/src/adapters/mlb.js";
import { SeasonStore } from "../apps/mlb/worker/src/store.js";
import { SLOW_FEEDS, createSnapshotLoader } from "../apps/mlb/worker/src/snapshot.js";
import { createDurableObjectContext } from "./durable-object-context.js";
import { FAILED_FEED_WAIT_MS, createMemoryStorage } from "../shared/worker/feed-keeper.js";
import { describeEspnBoxScore } from "../apps/wnba/worker/src/adapters/espn-box-score.js";
import { ESPN_BOX_SCORES, mintPlayerIds } from "../apps/wnba/tests/espn-box-score-fixtures.js";

const FIXTURE = "2026-09-24-evening";

/** @param {string} name */
function readFixture(name) {
  return JSON.parse(
    readFileSync(new URL(`../apps/mlb/tests/fixtures/${name}.json`, import.meta.url), "utf8"),
  );
}

/** @param {any} responses */
function corruptScores(responses) {
  for (const name of ["schedule", "postseason", "seasonGames"])
    for (const day of responses[name]?.dates ?? [])
      for (const game of day.games) game.teams.home.score = "malformed";
}

/** @param {string} feed @param {any} answer */
function corruptFeed(feed, answer) {
  if (feed === "standings") {
    answer.records[0].teamRecords[0].wins = "bad";
    return;
  }
  const game = answer.dates.flatMap((day) => day.games)[0];
  game.linescore = { ...game.linescore, currentInning: "invalid" };
}

const FIELDS = { standings: "standings", seasonGames: "schedule", postseason: "series" };

for (const feed of /** @type {const} */ (["standings", "seasonGames", "postseason"])) {
  for (const isWarm of [false, true]) {
    test(`a malformed MLB ${feed} feed never replaces its ${isWarm ? "good" : "empty"} cache and retries after correction`, async () => {
      const fixture = readFixture(FIXTURE);
      fixture.responses.seasonGames = readFixture("2026-10-09-season").responses.seasonGames;
      const field = FIELDS[feed];
      let now = Date.parse(fixture.now);
      let isMalformed = !isWarm;
      let feedReads = 0;
      let first;
      const fetchImpl = async (url) => {
        const requests = Object.fromEntries(
          Object.entries(
            listMlbRequests(
              fixture.season,
              now,
              fixture.responses.season.seasons[0].regularSeasonEndDate,
            ),
          ).map(([key, path]) => [key, MLB_API + path]),
        );
        const requestedFeed = Object.keys(requests).find((key) => requests[key] === url);
        const answer = structuredClone(fixture.responses[requestedFeed]);
        if (!answer) return new Response("", { status: 404 });
        if (requestedFeed === feed) {
          feedReads++;
          if (isMalformed) corruptFeed(feed, answer);
        }
        return new Response(JSON.stringify(answer));
      };
      const storage = createMemoryStorage();
      const options = { fetchImpl, now: () => now, storage };
      let loader = createSnapshotLoader(options);
      if (isWarm) {
        first = await loader.loadSnapshot(fixture.season);
        now += SLOW_FEEDS[feed].maxAgeMs + 1;
        isMalformed = true;
      }
      if (feed === "postseason" && !isWarm) {
        await assert.rejects(
          () => loader.loadSnapshot(fixture.season),
          /Invalid sports data at inning/,
        );
      } else {
        const failed = await loader.loadSnapshot(fixture.season);
        assert.match(failed.failures[feed], /Invalid sports data/);
        if (isWarm) {
          assert.ok(first[field]);
          assert.deepEqual(failed[field], first[field]);
        }
      }
      assert.equal(feedReads, isWarm ? 2 : 1);
      isMalformed = false;
      if (feed === "seasonGames")
        fixture.responses.seasonGames.dates[0].games[0].venue = {
          name: "Corrected ballpark",
          location: { city: "Example" },
        };
      now += FAILED_FEED_WAIT_MS + 1;
      loader = createSnapshotLoader(options);
      const recovered = await loader.loadSnapshot(fixture.season);
      assert.equal(recovered.failures[feed], undefined);
      assert.ok(recovered[field]);
      assert.deepEqual(
        recovered[field],
        buildSnapshot(fixture.responses, { season: fixture.season, now })[field],
      );
      if (feed === "seasonGames")
        assert.equal(
          Object.values(recovered.schedule)
            .flat()
            .find(
              (game) => game.id === String(fixture.responses.seasonGames.dates[0].games[0].gamePk),
            ).ballpark.name,
          "Corrected ballpark",
        );
      assert.equal(feedReads, isWarm ? 3 : 2);
    });
  }
}

test("a partial historical MLB read cannot save invalid postseason log scores", () => {
  const fixture = readFixture("2025-final");
  const responses = structuredClone(fixture.responses);
  responses.schedule = null;
  responses.seasonGames = null;
  responses.postseason.dates[0].games[0].teams.home.score = "bad";
  assert.throws(
    () => buildSnapshot(responses, { season: fixture.season, now: Date.parse(fixture.now) }),
    /Invalid sports data at log/,
  );
});

test("recorded ESPN box scores reject malformed team counts and shooting before persistence", () => {
  const [id, game] = Object.entries(ESPN_BOX_SCORES.games)[0];
  for (const key of ["assists", "fieldGoalsMade-fieldGoalsAttempted"]) {
    const summary = structuredClone(game.summary);
    summary.boxscore.teams[0].statistics.find((stat) => stat.name === key).displayValue = "bad";
    const playerIds = mintPlayerIds(summary);
    assert.throws(
      () => describeEspnBoxScore(summary, { id, season: 2026, isCupFinal: false }, playerIds),
      /Invalid sports data at (away|home).stats/,
    );
  }
});

test("malformed MLB adapter output preserves the last season and reaches feed health, then recovers", async () => {
  const fixture = readFixture(FIXTURE);
  const now = Date.parse(fixture.now);
  let responses = fixture.responses;
  const { ctx } = createDurableObjectContext();
  /** @returns {Promise<any>} */
  const loadSnapshot = async () => buildSnapshot(responses, { season: fixture.season, now });
  const store = new SeasonStore(
    ctx,
    {},
    {
      now: () => now,
      createLoadSnapshot: () => loadSnapshot,
    },
  );
  await store.updateSeason();
  const key = `seasons/${fixture.season}`;
  const saved = await store.docs.read(key);
  assert.ok(saved);
  responses = structuredClone(fixture.responses);
  corruptScores(responses);
  await store.updateSeason();
  assert.deepEqual(await store.docs.read(key), saved);
  assert.match((await store.docs.read("live/status")).detail, /Invalid sports data/);
  const failing = (await store.docs.read("live/feeds")).failing;
  assert.match(JSON.stringify(failing), /Invalid sports data/);
  assert.doesNotMatch(JSON.stringify(failing), /malformed/);
  responses = fixture.responses;
  await store.updateSeason();
  assert.deepEqual(await store.docs.read(key), saved);
  assert.deepEqual((await store.docs.read("live/feeds")).failing, {});
});
