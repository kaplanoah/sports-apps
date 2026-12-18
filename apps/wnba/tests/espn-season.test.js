import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  buildSnapshot,
  ESPN_DAY_REQUEST,
  ESPN_STANDINGS_REQUEST,
  NETWORKS_REQUEST,
  REQUESTS,
} from "../worker/src/adapters/wnba.js";
import { mapById } from "#shared/nearest-games.js";
import { readEspnSeason } from "../worker/src/adapters/espn-season.js";
import { nameGamePart } from "../../../shared/worker/basketball-documents.js";
import { nameSummaryRequest } from "../worker/src/adapters/lead.js";
import { findTeamCodeByEspnId } from "../page/js/teams.js";
import { createSnapshotLoader } from "../worker/src/snapshot.js";
import { SeasonStore } from "../worker/src/store.js";
import { createDurableObjectContext } from "../../../tests/durable-object-context.js";
import { createMemoryStorage } from "../../../shared/worker/feed-keeper.js";
import { ESPN, unplayEspnEvent } from "./espn-fixtures.js";

/** @param {string} name */
const readFixture = (name) =>
  JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8"));

const AFTERNOON = readFixture("2026-09-30-afternoon.json");
// The league's schedule the next day, with the afternoon's games final.
const NEXT_DAY = readFixture("2026-10-01-games.json");
// ESPN's standings and the season's months, recorded once the season was over.
const ESPN_SEASON = readFixture("2026-12-16-espn-season.json");
const SEASON = AFTERNOON.season;
const MORNING = Date.parse("2026-10-01T14:00:00Z");
const TONIGHT_ID = "1042600132";
const TONIGHT_ESPN_ID = "401918019";

const LEAGUE_FEEDS = new Map([
  [REQUESTS.scoreboard, "scoreboard"],
  [REQUESTS.schedule, "schedule"],
  [REQUESTS.bracket(SEASON), "bracket"],
  [REQUESTS.standings(SEASON), "standings"],
]);

/**
 * ESPN's month as it stood at `time`, each game starting after then not yet played.
 * @param {string} month
 * @param {number} time
 */
function readMonthAt(month, time) {
  const answer = structuredClone(ESPN_SEASON.months[month]);
  for (const event of answer.events) if (Date.parse(event.date) > time) unplayEspnEvent(event);
  return answer;
}

/**
 * @param {number} time
 * @returns {[string, any][]}
 */
const listMonthAnswers = (time) =>
  Object.keys(ESPN_SEASON.months).map((month) => [
    NETWORKS_REQUEST(month),
    readMonthAt(month, time),
  ]);

/** @type {[string, any][]} */
const ESPN_STANDINGS = [
  [ESPN_STANDINGS_REQUEST(SEASON, { isLeagueWide: true }), ESPN_SEASON.standings.league],
  [ESPN_STANDINGS_REQUEST(SEASON), ESPN_SEASON.standings.conferences],
];

/** ESPN's answers on the afternoon of Sep 30, before either of its games tipped off. */
function readAfternoonAnswers() {
  const now = Date.parse(AFTERNOON.now);
  const day = structuredClone(ESPN.answers[ESPN_DAY_REQUEST("20260930")]);
  day.events.forEach(unplayEspnEvent);
  return new Map([
    ...listMonthAnswers(now),
    ...ESPN_STANDINGS,
    [ESPN_DAY_REQUEST("20260930"), day],
  ]);
}

/**
 * ESPN's answers at `time`, the next day, with both of Sep 30's games final.
 * @param {number} time
 */
const readNextDayAnswers = (time) =>
  new Map([...listMonthAnswers(time), ...ESPN_STANDINGS, ...Object.entries(ESPN.answers)]);

/**
 * The WNBA's store over the league's feeds from `league`, the afternoon's at first, read through its
 * own snapshot loader and identity ledger, with the league refusing while `refusing.league` is set,
 * as Akamai does, and
 * ESPN answering from `espn` by URL, or refusing too while `refusing.espn` is set, and the identity
 * ledger failing every check of an ESPN association while `refusing.identity` is set.
 */
function createStore() {
  const clock = { now: Date.parse(AFTERNOON.now) };
  const refusing = { league: false, espn: false, identity: false };
  const answers = { league: AFTERNOON.responses, espn: readAfternoonAnswers() };
  /** @param {RequestInfo | URL} input */
  const fetchImpl = async (input) => {
    const url = String(input);
    const feed = LEAGUE_FEEDS.get(url);
    if (feed && refusing.league)
      return new Response("<html><title>Access Denied</title></html>", { status: 403 });
    if (feed) return Response.json(answers.league[feed]);
    if (refusing.espn) return new Response("", { status: 503 });
    return Response.json(answers.espn.get(url) ?? { events: [] });
  };
  const { ctx, stored } = createDurableObjectContext();
  const storage = createMemoryStorage();
  /** @type {string[]} */
  const savedReads = [];
  /** @type {InstanceType<typeof SeasonStore>} */
  let store;
  // The store builds its loader before its identity ledger exists.
  const identityLookup = {
    readEligible: (
      /** @type {"game" | "player"} */ type,
      /** @type {string} */ vendor,
      /** @type {string} */ id,
    ) => {
      if (refusing.identity) throw new Error("The identity ledger failed");
      return store.identities.lookup.readEligible(type, vendor, id);
    },
    nameStoreIds: (
      /** @type {"game" | "player"} */ type,
      /** @type {{ vendorId: string, facts: object }[]} */ records,
    ) => store.identities.lookup.nameStoreIds(type, records),
    readVendorId: (
      /** @type {"game" | "player"} */ type,
      /** @type {string} */ vendor,
      /** @type {string} */ id,
    ) => store.identities.lookup.readVendorId(type, vendor, id),
  };
  store = new SeasonStore(
    ctx,
    {},
    {
      now: () => clock.now,
      fetchImpl,
      createLoadSnapshot: (fetchWith) =>
        createSnapshotLoader({
          fetchImpl: fetchWith,
          storage,
          now: () => clock.now,
          readDoc: (key) => {
            savedReads.push(key);
            return ctx.storage.get(key);
          },
          identityLookup,
        }).loadSnapshot,
    },
  );
  return { store, stored, clock, refusing, answers, savedReads };
}

/** @param {InstanceType<typeof SeasonStore>} store */
const readSeason = async (store) => ({
  record: await store.docs.read(`seasons/${SEASON}`),
  schedule: await store.docs.read(`schedules/${SEASON}`),
});

/** @param {any[]} games @param {string} id */
const findGame = (games, id) => games.find((game) => game.id === id);

// The league's own account of the afternoon's games, from its schedule the next day.
const NEXT_DAY_SNAPSHOT = buildSnapshot(
  { ...AFTERNOON.responses, scoreboard: null, schedule: NEXT_DAY.preview.schedule },
  { season: SEASON, now: MORNING },
);

// The recorded schedule leaves out the status text, which the league's scoreboard writes as ESPN's,
// and each team's series wins, which its series say.
/** What a fan reads of a finished game. */
const readResult = (/** @type {any} */ game) => ({
  id: game.id,
  state: game.state,
  away: { team: game.away.team, score: game.away.score },
  home: { team: game.home.team, score: game.home.score },
});

/** Where a fan reads a game stands. */
const readProgress = (/** @type {any} */ game) => ({
  ...readResult(game),
  status: game.status,
  period: game.period,
  clock: game.clock,
});

/** @param {any} series */
const readSeriesWins = (series) => ({
  [series.top.team]: series.top.wins,
  [series.bottom.team]: series.bottom.wins,
});

/** @param {any} game */
const readGameSeriesWins = (game) => ({
  [game.away.team]: game.away.seriesWins,
  [game.home.team]: game.home.seriesWins,
});

const LEAGUE_OUTAGES = [
  {
    name: "the league's scoreboard refusing while its schedule from the day before still counts",
    time: MORNING,
  },
  {
    name: "every one of the league's feeds refusing once its kept answers are a day old",
    time: Date.parse("2026-10-01T22:00:00Z"),
  },
];

for (const outage of LEAGUE_OUTAGES)
  test(`with ${outage.name}, a fan sees the night's finals and their series from ESPN, as the league's own schedule later told them`, async () => {
    const { store, clock, refusing, answers } = createStore();
    await store.updateSeason();
    const before = await readSeason(store);
    assert.equal(findGame(before.record.games, TONIGHT_ID).state, "pre");

    refusing.league = true;
    answers.espn = readNextDayAnswers(outage.time);
    clock.now = outage.time;
    await store.updateSeason();

    const { record, schedule } = await readSeason(store);
    const finals = NEXT_DAY_SNAPSHOT.schedule.filter(
      (game) => findGame(before.schedule.games, game.id)?.state === "pre" && game.state === "final",
    );
    assert.equal(finals.length, 2);
    for (const final of finals) {
      assert.deepEqual(readResult(findGame(schedule.games, final.id)), readResult(final));
      assert.deepEqual(readResult(findGame(record.games, final.id)), readResult(final));
      assert.match(findGame(record.games, final.id).status, /^Final/);
    }
    const series = record.series.find((/** @type {any} */ record) => record.id === "1-3");
    assert.deepEqual(
      series,
      NEXT_DAY_SNAPSHOT.series.find((record) => record.id === "1-3"),
    );
    assert.deepEqual(
      readGameSeriesWins(findGame(record.games, TONIGHT_ID)),
      readSeriesWins(series),
    );
  });

/**
 * ESPN's answers at `time` on the night of Sep 30, with its first game in its last half minute.
 * @param {number} time
 */
function readTonightLiveAnswers(time) {
  const answers = structuredClone(readNextDayAnswers(time));
  const live = {
    period: 4,
    displayClock: "0:30",
    type: { state: "in", shortDetail: "0:30 - 4th" },
  };
  for (const answer of answers.values())
    for (const event of answer.events ?? [])
      if (event.id === TONIGHT_ESPN_ID)
        for (const holder of [event, ...event.competitions]) holder.status = structuredClone(live);
  return answers;
}

const LAST_PLAY = { type: { text: "End Game" }, wallclock: "2026-10-01T01:11:27Z" };

/**
 * A store that saw tonight's first game under way from ESPN while the league refused it.
 */
async function createStoreWatchingTonight() {
  const created = createStore();
  const { store, clock, refusing, answers } = created;
  await store.updateSeason();
  refusing.league = true;
  for (const time of ["2026-10-01T01:05:00Z", "2026-10-01T01:10:00Z"]) {
    clock.now = Date.parse(time);
    answers.espn = readTonightLiveAnswers(clock.now);
    await store.updateSeason();
  }
  assert.equal(findGame((await readSeason(store)).record.games, TONIGHT_ID).state, "live");
  return created;
}

/**
 * ESPN's answers at `time` once tonight's first game is final, its summary logging `plays`.
 * @param {number} time
 * @param {any[]} plays
 */
const readTonightFinalAnswers = (time, plays) =>
  new Map([...readNextDayAnswers(time), [nameSummaryRequest(TONIGHT_ESPN_ID), { plays }]]);

test("with the league refusing, a final ESPN saw under way takes the time of its last play from ESPN", async () => {
  const { store, clock, answers } = await createStoreWatchingTonight();

  clock.now = Date.parse("2026-10-01T01:20:00Z");
  answers.espn = readTonightFinalAnswers(clock.now, [LAST_PLAY]);
  await store.updateSeason();

  const final = findGame((await readSeason(store)).record.games, TONIGHT_ID);
  assert.equal(final.state, "final");
  assert.equal(final.end, LAST_PLAY.wallclock);
});

test("with the league refusing, a final takes ESPN's last play once ESPN logs it after the game reads final", async () => {
  const { store, clock, answers } = await createStoreWatchingTonight();

  clock.now = Date.parse("2026-10-01T01:20:00Z");
  answers.espn = readTonightFinalAnswers(clock.now, []);
  await store.updateSeason();
  const final = findGame((await readSeason(store)).record.games, TONIGHT_ID);
  assert.equal(final.state, "final");
  assert.notEqual(final.end, LAST_PLAY.wallclock);

  clock.now = Date.parse("2026-10-01T01:23:00Z");
  answers.espn = readTonightFinalAnswers(clock.now, [LAST_PLAY]);
  await store.updateSeason();

  assert.equal(
    findGame((await readSeason(store)).record.games, TONIGHT_ID).end,
    LAST_PLAY.wallclock,
  );
});

test("with the league refusing, a final takes ESPN's last play after a read that couldn't confirm the schedule left the game out", async () => {
  const { store, clock, answers } = await createStoreWatchingTonight();

  clock.now = Date.parse("2026-10-01T01:12:00Z");
  answers.espn = readTonightLiveAnswers(clock.now);
  const day = answers.espn.get(ESPN_DAY_REQUEST("20260930"));
  day.events = day.events.filter((/** @type {any} */ event) => event.id === TONIGHT_ESPN_ID);
  await store.verifyReminderGames();

  clock.now = Date.parse("2026-10-01T01:20:00Z");
  answers.espn = readTonightFinalAnswers(clock.now, [LAST_PLAY]);
  await store.updateSeason();

  assert.equal(
    findGame((await readSeason(store)).record.games, TONIGHT_ID).end,
    LAST_PLAY.wallclock,
  );
});

const LEFT_LIVE_ID = "1042600112";

/**
 * The league's feeds the next morning, its scoreboard moved on to the new day and its schedule still
 * holding the night's overtime game as under way, tied at the end of regulation.
 */
function readLeftLiveAnswers() {
  const schedule = structuredClone(NEXT_DAY.preview.schedule);
  const game = schedule.leagueSchedule.gameDates
    .flatMap((/** @type {any} */ day) => day.games)
    .find((/** @type {any} */ game) => game.gameId === LEFT_LIVE_ID);
  Object.assign(game, { gameStatus: 2, gameStatusText: "1st OT" });
  game.homeTeam.score = game.awayTeam.score = 95;
  const scoreboard = structuredClone(AFTERNOON.responses.scoreboard);
  Object.assign(scoreboard.scoreboard, { gameDate: "2026-10-01", games: [] });
  return { ...AFTERNOON.responses, schedule, scoreboard };
}

test("with every league feed answering but the schedule left behind on a game the scoreboard moved on from, a fan sees its final from ESPN in both the games and the schedule", async () => {
  const { store, clock, answers } = createStore();
  await store.updateSeason();

  const dayLater = LEAGUE_OUTAGES[1].time;
  answers.league = readLeftLiveAnswers();
  answers.espn = readNextDayAnswers(dayLater);
  clock.now = dayLater;
  await store.updateSeason();

  const { record, schedule } = await readSeason(store);
  const final = findGame(NEXT_DAY_SNAPSHOT.schedule, LEFT_LIVE_ID);
  for (const games of [record.games, schedule.games]) {
    assert.deepEqual(readResult(findGame(games, LEFT_LIVE_ID)), readResult(final));
    assert.equal(findGame(games, LEFT_LIVE_ID).status, "Final/OT");
  }
});

/**
 * ESPN's answers with each game starting at `start` postponed, which ESPN marks over but not
 * completed.
 * @param {Map<string, any>} answers
 * @param {string} start
 */
function postponeEspnGames(answers, start) {
  const postponed = structuredClone(answers);
  for (const answer of postponed.values())
    for (const event of answer.events ?? []) {
      const [competition] = event.competitions;
      if (Date.parse(competition.date) !== Date.parse(start)) continue;
      unplayEspnEvent(event);
      for (const holder of [competition, event])
        holder.status.type = { state: "post", completed: false, shortDetail: "Postponed" };
    }
  return postponed;
}

for (const outage of LEAGUE_OUTAGES)
  test(`with ${outage.name}, a game ESPN postponed stays as saved, never a final`, async () => {
    const { store, clock, refusing, answers } = createStore();
    await store.updateSeason();
    const before = await readSeason(store);
    const { start } = findGame(before.record.games, TONIGHT_ID);

    refusing.league = true;
    answers.espn = postponeEspnGames(readNextDayAnswers(outage.time), start);
    clock.now = outage.time;
    await store.updateSeason();

    const { record, schedule } = await readSeason(store);
    for (const [now, then] of [
      [record, before.record],
      [schedule, before.schedule],
    ])
      assert.deepEqual(
        readProgress(findGame(now.games, TONIGHT_ID)),
        readProgress(findGame(then.games, TONIGHT_ID)),
      );
  });

test("the store reads the saved season for ESPN's answer once a league feed fails, and not while every feed answers and none is behind", async () => {
  const { store, clock, refusing, answers, savedReads } = createStore();
  await store.updateSeason();
  clock.now = MORNING;
  answers.espn = readNextDayAnswers(MORNING);
  await store.updateSeason();
  assert.deepEqual(savedReads, []);

  refusing.league = true;
  clock.now += 10 * 60 * 1000;
  await store.updateSeason();
  assert.deepEqual(savedReads.sort(), [`schedules/${SEASON}`, `seasons/${SEASON}`]);
});

test("a copy of the season from ESPN that can't be read leaves the league's answers to save on their own", async () => {
  const { store, clock, refusing, answers } = createStore();
  await store.updateSeason();

  refusing.league = true;
  refusing.identity = true;
  clock.now = MORNING;
  answers.espn = readNextDayAnswers(MORNING);
  await store.updateSeason();

  assert.notEqual((await store.docs.read("live/status")).error, "upstream_error");
  assert.ok("espnSeason" in (await store.docs.read("live/feeds")).failing);
});

test("with the league and ESPN both refusing, the saved season stays as it was", async () => {
  const { store, clock, refusing } = createStore();
  await store.updateSeason();
  const before = await readSeason(store);

  refusing.league = true;
  refusing.espn = true;
  clock.now = LEAGUE_OUTAGES[1].time;
  await store.updateSeason();

  assert.deepEqual(await readSeason(store), before);
});

test("with nothing saved and every source refusing, the store makes up no season", async () => {
  const { store, refusing } = createStore();
  refusing.league = true;
  refusing.espn = true;

  await store.updateSeason();

  assert.deepEqual(await readSeason(store), { record: null, schedule: null });
  assert.equal((await store.docs.read("live/status")).error, "upstream_error");
});

/**
 * ESPN's reads the next morning, over what the store saved the afternoon before, and the store's
 * identity lookup.
 */
async function readMorningSeason() {
  const { store } = createStore();
  await store.updateSeason();
  const { record, schedule } = await readSeason(store);
  const reads = {
    months: listMonthAnswers(MORNING).map(([, answer]) => answer),
    days: Object.values(ESPN.answers),
    standings: {
      league: ESPN_SEASON.standings.league,
      conferences: ESPN_SEASON.standings.conferences,
    },
    record,
    schedule,
  };
  return { reads, lookup: store.identities.lookup };
}

test("ESPN moves along only a game its association with the store's game vouches for", async () => {
  const { reads, lookup } = await readMorningSeason();
  const moved = await readEspnSeason(reads, lookup);
  assert.deepEqual(moved.games.map((game) => game.id).sort(), ["1042600112", TONIGHT_ID]);
  assert.equal(moved.recordParts[nameGamePart(TONIGHT_ID)].state, "final");
  assert.equal(moved.scheduleParts[nameGamePart(TONIGHT_ID)].state, "final");
  assert.deepEqual(
    moved.guards[nameGamePart(TONIGHT_ID)].map((guard) => guard.internalId),
    [TONIGHT_ID],
  );

  const namingAnother = {
    readEligible: async (
      /** @type {"game" | "player"} */ type,
      /** @type {string} */ vendor,
      /** @type {string} */ id,
    ) => {
      const guard = await lookup.readEligible(type, vendor, id);
      return guard && { ...guard, internalId: "1042600131" };
    },
  };
  for (const otherLookup of [null, namingAnother]) {
    const unmoved = await readEspnSeason(reads, otherLookup);
    assert.deepEqual(unmoved.games, []);
    assert.deepEqual(Object.keys(unmoved.scheduleParts), []);
    assert.ok(!Object.keys(unmoved.recordParts).some((name) => name.startsWith("games/")));
  }
});

/** @param {any} answer an ESPN scoreboard, with each score as it shows before ESPN has one */
function unscoreEspnAnswer(answer) {
  const unscored = structuredClone(answer);
  for (const event of unscored.events ?? [])
    for (const competition of event.competitions ?? [])
      for (const competitor of competition.competitors ?? []) competitor.score = "--";
  return unscored;
}

test("ESPN moves along no game it gives no score", async () => {
  const { reads, lookup } = await readMorningSeason();
  const unscored = {
    ...reads,
    months: reads.months.map(unscoreEspnAnswer),
    days: reads.days.map(unscoreEspnAnswer),
  };
  const moved = await readEspnSeason(unscored, lookup);
  assert.deepEqual(moved.games, []);
  assert.deepEqual(Object.keys(moved.scheduleParts), []);
});

/**
 * @param {any} reads
 * @param {any[]} games
 */
function saveGames(reads, games) {
  const byId = mapById(games);
  /** @param {any[] | undefined} list */
  const replace = (list) => list?.map((game) => byId.get(game.id) ?? game);
  return {
    ...reads,
    record: {
      ...reads.record,
      games: replace(reads.record.games),
      nearestGames: replace(reads.record.nearestGames),
    },
    schedule: { ...reads.schedule, games: replace(reads.schedule.games) },
  };
}

test("ESPN moves a final along again only when its series wins differ from the saved ones", async () => {
  const { reads, lookup } = await readMorningSeason();
  const { games } = await readEspnSeason(reads, lookup);
  assert.deepEqual((await readEspnSeason(saveGames(reads, games), lookup)).games, []);

  const tonight = findGame(games, TONIGHT_ID);
  const leader = tonight.home.seriesWins > tonight.away.seriesWins ? "home" : "away";
  const behind = {
    ...tonight,
    [leader]: { ...tonight[leader], seriesWins: tonight[leader].seriesWins - 1 },
  };
  const corrected = await readEspnSeason(
    saveGames(reads, [...games.filter((game) => game.id !== TONIGHT_ID), behind]),
    lookup,
  );
  assert.deepEqual(
    corrected.games.map((game) => game.id),
    [TONIGHT_ID],
  );
  assert.deepEqual(readGameSeriesWins(corrected.games[0]), readGameSeriesWins(tonight));
});

test("ESPN's standings stand in for the league's only once ESPN counts more games played, and then read as the league's", async () => {
  const { reads } = await readMorningSeason();
  const afternoon = buildSnapshot(AFTERNOON.responses, {
    season: SEASON,
    now: Date.parse(AFTERNOON.now),
  });
  assert.deepEqual(reads.record.standings, afternoon.standings);
  assert.equal((await readEspnSeason(reads, null)).recordParts.standings, undefined);

  const [leader, ...rest] = reads.record.standings;
  const behind = {
    ...reads,
    record: { ...reads.record, standings: [{ ...leader, wins: leader.wins - 1 }, ...rest] },
  };
  const standing = await readEspnSeason(behind, null);
  assert.deepEqual(standing.recordParts.standings, afternoon.standings);
  assert.deepEqual(standing.guards.standings, []);

  const allStar = NEXT_DAY_SNAPSHOT.schedule.find((game) => game.allStar);
  const withAllStar = await readEspnSeason(
    { ...behind, schedule: { ...reads.schedule, games: [...reads.schedule.games, allStar] } },
    null,
  );
  assert.deepEqual(withAllStar.recordParts.standings, afternoon.standings);
});

test("ESPN changes the record's games, and which are each team's nearest, only among the games the record holds", async () => {
  const { reads, lookup } = await readMorningSeason();
  const moved = await readEspnSeason(reads, lookup);
  assert.ok(moved.recordParts.nearest.includes(TONIGHT_ID));

  /** @param {any[]} games */
  const omitTonight = (games) => games.filter((game) => game.id !== TONIGHT_ID);
  const unheld = await readEspnSeason(
    {
      ...reads,
      record: {
        ...reads.record,
        games: omitTonight(reads.record.games),
        nearestGames: omitTonight(reads.record.nearestGames),
      },
    },
    lookup,
  );
  assert.ok(unheld.games.some((game) => game.id === TONIGHT_ID));
  assert.equal(unheld.recordParts.nearest, undefined);
  assert.equal(unheld.recordParts[nameGamePart(TONIGHT_ID)], undefined);
  assert.ok(unheld.scheduleParts[nameGamePart(TONIGHT_ID)]);
});

test("ESPN's standings stand in only while its tables list every team once, each with its place", async () => {
  const { reads } = await readMorningSeason();
  const [leader, ...rest] = reads.record.standings;
  const record = { ...reads.record, standings: [{ ...leader, wins: leader.wins - 1 }, ...rest] };
  const { entries } = ESPN_SEASON.standings.league.standings;
  /** @param {any[]} rows */
  const readWith = async (rows) =>
    (
      await readEspnSeason(
        {
          ...reads,
          record,
          standings: { ...reads.standings, league: { standings: { entries: rows } } },
        },
        null,
      )
    ).recordParts.standings;

  assert.equal((await readWith(entries)).length, entries.length);
  assert.equal(await readWith(entries.slice(1)), undefined);
  assert.equal(await readWith([...entries.slice(1), entries[1]]), undefined);

  const [east, west] = ESPN_SEASON.standings.conferences.children;
  const conferences = {
    children: [
      east,
      { ...west, standings: { entries: [...west.standings.entries, east.standings.entries[0]] } },
    ],
  };
  const listedTwice = await readEspnSeason(
    { ...reads, record, standings: { ...reads.standings, conferences } },
    null,
  );
  assert.equal(listedTwice.recordParts.standings, undefined);

  const [unplaced, ...placed] = structuredClone(east.standings.entries);
  unplaced.stats = unplaced.stats.filter((/** @type {any} */ stat) => stat.name !== "playoffSeed");
  const withoutPlace = await readEspnSeason(
    {
      ...reads,
      record,
      standings: {
        ...reads.standings,
        conferences: {
          children: [{ ...east, standings: { entries: [unplaced, ...placed] } }, west],
        },
      },
    },
    null,
  );
  assert.equal(withoutPlace.recordParts.standings, undefined);

  const leftOut = String(east.standings.entries[0].team.id);
  /** @param {any[]} rows */
  const omitLeftOut = (rows) => rows.filter((row) => String(row.team.id) !== leftOut);
  const bothLeaveOut = await readEspnSeason(
    {
      ...reads,
      record: { ...reads.record, standings: [] },
      standings: {
        league: { standings: { entries: omitLeftOut(entries) } },
        conferences: {
          children: [
            { ...east, standings: { entries: omitLeftOut(east.standings.entries) } },
            west,
          ],
        },
      },
    },
    null,
  );
  assert.equal(bothLeaveOut.recordParts.standings, undefined);
});

test("ESPN's WNBA standings take each team's record from the league-wide table and its conference place from the conference one", async () => {
  const { reads } = await readMorningSeason();
  const [leader, ...rest] = reads.record.standings;
  const record = { ...reads.record, standings: [{ ...leader, wins: leader.wins - 1 }, ...rest] };
  const league = structuredClone(ESPN_SEASON.standings.league);
  const [first] = league.standings.entries;
  /** @param {string} name @param {string} value */
  const setStat = (name, value) => {
    first.stats.find((/** @type {any} */ stat) => stat.name === name).displayValue = value;
  };
  setStat("clincher", "e");
  setStat("streak", "L9");
  setStat("gamesBehind", "2");
  const { recordParts } = await readEspnSeason(
    { ...reads, record, standings: { ...reads.standings, league } },
    null,
  );
  const listed = recordParts.standings.find(
    (/** @type {any} */ row) => row.team === findTeamCodeByEspnId(String(first.team.id)),
  );
  const saved = reads.record.standings.find((/** @type {any} */ row) => row.team === listed.team);
  assert.equal(listed.clinch, "o");
  assert.equal(listed.streak, "L 9");
  assert.equal(listed.gamesBack, 2);
  assert.equal(listed.conferencePlace, saved.conferencePlace);
  assert.equal(listed.conferenceGamesBack, saved.conferenceGamesBack);
});
