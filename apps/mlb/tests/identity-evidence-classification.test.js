import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { classifyCandidate } from "../worker/src/identity-evidence-classification.js";
import { listMlbRequests } from "../worker/src/adapters/feed-requests.js";
import { readClubId } from "../page/js/mlb-ids.js";
const fixture = JSON.parse(
  readFileSync(new URL("./fixtures/2026-10-09-season.json", import.meta.url), "utf8"),
);
const game = fixture.responses.seasonGames.dates
  .flatMap((day) => day.games)
  .find((row) => row.gamePk === 849845);
assert.ok(game);
const requestPath = listMlbRequests(
  fixture.season,
  typeof fixture.now === "number" ? fixture.now : Date.parse(fixture.now),
).seasonGames;
const catalog = {
  provider: "mlb-stats",
  selection: "configured-season",
  requestPath,
  games: [game],
};
const candidate = {
  vendorId: "849845",
  facts: {
    season: fixture.season,
    date: game.officialDate,
    away: readClubId(game.teams.away.team.id),
    home: readClubId(game.teams.home.team.id),
  },
};
/** @param {any} entry @param {any} source @param {number[]} seasons */
const classify = (entry = candidate, source = catalog, seasons = [fixture.season]) =>
  classifyCandidate(entry, [source], seasons);

test("recorded provider-owned MLB game supports coherent retained facts", () => {
  assert.equal(classify().classification, "coherent supported");
  assert.deepEqual(classify().inconsistentFields, []);
});
test("real game existence does not clear an overlaid date or season", () => {
  const result = classify({
    ...candidate,
    facts: { ...candidate.facts, season: fixture.season - 1, date: "2026-01-01" },
  });
  assert.equal(result.classification, "inconsistent supported");
  assert.deepEqual(result.inconsistentFields, ["season", "date"]);
  const partial = classify({
    ...candidate,
    facts: { season: fixture.season - 1, date: "2025-01-01" },
  });
  assert.equal(partial.classification, "inconsistent supported");
  assert.deepEqual(partial.missingRetainedFields, ["away", "home"]);
});
test("same-number legitimate game and input documents remain untouched", () => {
  const snapshot = structuredClone({ candidate, catalog });
  classify();
  assert.deepEqual({ candidate, catalog }, snapshot);
});
test("synthetic Triple-A metadata for 666200 is excluded rather than deleted", () => {
  const path = new URL(requestPath, "https://example.test");
  path.searchParams.set("sportId", "11");
  const entry = { vendorId: "666200", facts: candidate.facts };
  const source = {
    ...catalog,
    requestPath: path.pathname + path.search,
    games: [{ ...game, gamePk: 666200 }],
  };
  assert.equal(classify(entry, source).classification, "excluded competition");
  assert.equal(entry.vendorId, "666200");
});
test("pitcher 666200 without independently captured game evidence stays unresolved", () => {
  assert.equal(classify({ ...candidate, vendorId: "666200" }).classification, "unresolved");
});
test("requested-ID box echoes and candidate-filtered schedules are circular", () => {
  for (const path of [
    `/api/v1/game/849845/boxscore?sportId=1&season=${fixture.season}`,
    requestPath + "&gamePks=849845",
  ]) {
    assert.equal(
      classify(candidate, { ...catalog, requestPath: path }).classification,
      "unresolved",
    );
  }
});
test("a ledger-derived season does not establish independent scope", () => {
  assert.equal(
    classify(candidate, { ...catalog, selection: "ledger-season" }).classification,
    "unresolved",
  );
});
test("unsupported or contradictory season scope stays unknown", () => {
  assert.equal(classify(candidate, catalog, []).classification, "unresolved");
  assert.equal(
    classify(candidate, { ...catalog, games: [{ ...game, season: fixture.season - 1 }] })
      .classification,
    "unresolved",
  );
});
test("missing or invalid official dates and matchups cannot verify", () => {
  for (const patch of [
    { officialDate: null },
    { officialDate: "2026-02-30" },
    { teams: {} },
    { teams: { away: game.teams.away, home: game.teams.away } },
  ]) {
    assert.equal(
      classify(candidate, { ...catalog, games: [{ ...game, ...patch }] }).classification,
      "unresolved",
    );
  }
});
test("only provider-owned gamePk binds the candidate, not a generic id echo", () => {
  const row = { ...game, id: game.gamePk };
  delete row.gamePk;
  assert.equal(classify(candidate, { ...catalog, games: [row] }).classification, "unresolved");
});
test("conflicting independent records do not select whichever agrees", () => {
  assert.equal(
    classify(candidate, { ...catalog, games: [game, { ...game, officialDate: "2026-01-01" }] })
      .classification,
    "unresolved",
  );
});
test("retained facts are compared separately and absent facts are explicit", () => {
  assert.equal(classify({ ...candidate, facts: {} }).classification, "unresolved");
  const result = classify({ ...candidate, facts: { season: fixture.season } });
  assert.equal(result.classification, "unresolved");
  assert.equal(result.reason, "retained_facts_incomplete");
  assert.deepEqual(result.missingRetainedFields, ["date", "away", "home"]);
});

test("unverified provider identity and absolute external locations are not admissible catalogs", () => {
  assert.equal(
    classify(candidate, { ...catalog, provider: "unknown" }).classification,
    "unresolved",
  );
  assert.equal(
    classify(candidate, { ...catalog, requestPath: "https://example.test" + requestPath })
      .classification,
    "unresolved",
  );
});
test("non-admitted MLB game types stay excluded", () => {
  assert.equal(
    classify(candidate, { ...catalog, games: [{ ...game, gameType: "S" }] }).classification,
    "excluded competition",
  );
});

test("provider matchup must map to admitted MLB clubs", () => {
  const altered = {
    ...game,
    teams: { away: { team: { id: 900001 } }, home: { team: { id: 900002 } } },
  };
  assert.equal(classify(candidate, { ...catalog, games: [altered] }).classification, "unresolved");
});
test("retained start time needs available independent evidence and compares instants", () => {
  const entry = {
    ...candidate,
    facts: { ...candidate.facts, start: game.gameDate.replace("Z", "+00:00") },
  };
  assert.equal(classify(entry).classification, "coherent supported");
  assert.equal(
    classify(entry, { ...catalog, games: [{ ...game, gameDate: undefined }] }).classification,
    "unresolved",
  );
});

test("independent request scope must remain inside the actual MLB season policy", () => {
  const scopes = /** @type {Array<[string, string | null, number[]]>} */ ([
    ["season", "1900", [1900]],
    ["season", "2026.5", [2026.5]],
    ["season", null, [0]],
    ["sportId", null, [fixture.season]],
    ["sportId", "unknown", [fixture.season]],
  ]);
  for (const [key, value, examined] of scopes) {
    const path = new URL(requestPath, "https://example.test");
    if (value === null) path.searchParams.delete(key);
    else path.searchParams.set(key, value);
    assert.equal(
      classify(candidate, { ...catalog, requestPath: path.pathname + path.search }, examined)
        .classification,
      "unresolved",
    );
  }
});

test("malformed provider-owned game numbers are never evidence", () => {
  for (const id of [0, -1, 12.5, Number.MAX_SAFE_INTEGER + 1]) {
    const row = { ...game, gamePk: id };
    assert.equal(
      classify({ ...candidate, vendorId: String(id) }, { ...catalog, games: [row] }).classification,
      "unresolved",
    );
  }
});
test("excluded competition still requires a valid independent matchup", () => {
  const path = new URL(requestPath, "https://example.test");
  path.searchParams.set("sportId", "11");
  for (const id of [0, -1, 12.5, Number.MAX_SAFE_INTEGER + 1]) {
    const row = {
      ...game,
      gamePk: 666200,
      teams: { away: { team: { id } }, home: { team: { id: 144 } } },
    };
    assert.equal(
      classify(
        { ...candidate, vendorId: "666200" },
        { ...catalog, requestPath: path.pathname + path.search, games: [row] },
      ).classification,
      "unresolved",
    );
  }
});
