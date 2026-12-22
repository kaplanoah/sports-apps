import "../../../tests/eastern-time-zone.js";
import test from "node:test";
import assert from "node:assert/strict";
import {
  createSearchContext,
  createSearchDictionary,
  listSearchGames,
} from "#shared/game-search.js";
import { readSentWords, readTypedSearch } from "#shared/search-reading.js";
import {
  listGamesWithout,
  listPhrasings,
  sweepMisspellings,
  sweepPhrasings,
  sweepPlayerNames,
  sweepPlayerNumbers,
  sweepTeamsWithoutGames,
} from "../../../tests/search-sweep.js";
import { listSeasonGames } from "../page/js/snapshot.js";
import { listSearchPages } from "../page/js/search-pages.js";
import { listTeamCodes } from "../page/js/teams.js";
import { createSearchTerms, readSearchGame } from "../page/js/search-terms.js";
import { AFTERNOON_NOW, readAfternoonSeason, readWholeSeason } from "./season-fixtures.js";
import { readPlayerIndex } from "./player-fixtures.js";

// The season on the afternoon of September 30, with its whole schedule from the next day's
// recording, and every team's roster on October 13.
const NOW = Date.parse(AFTERNOON_NOW);
const SEASON = readAfternoonSeason();
const SCHEDULE = readWholeSeason().schedule;
const GAMES = listSeasonGames(SEASON, { games: SCHEDULE });

/** @param {typeof GAMES} games @param {number} [season] */
function createContext(games, season = 2026) {
  const terms = createSearchTerms({ season, games, standings: SEASON.standings });
  return createSearchContext({
    terms,
    dictionary: createSearchDictionary(terms),
    games: listSearchGames(games, (game) => readSearchGame(game, null)),
    now: NOW,
  });
}

const CONTEXT = createContext(GAMES);
const PAGES = listSearchPages({
  season: 2026,
  index: readPlayerIndex(),
  isSettingShown: () => true,
});

test("typing each team's and place's name a key at a time, alone or in a search, finds no games from under three letters, names each team alone, finds what the whole search does once it reads it whole, and starts no player past its first word", () => {
  const phrasings = listPhrasings(CONTEXT, "liberty");
  assert.deepEqual(sweepPhrasings(phrasings, { context: CONTEXT, pages: PAGES }), []);
});

test("typing each team's and place's name of five letters or more with a letter wrong, each way a thumb gets one wrong, finds only games the name's own letters find, or nothing, never another name's", () => {
  assert.deepEqual(sweepMisspellings({ context: CONTEXT, pages: PAGES }), []);
});

test("typing each player's first, last, or whole name a key at a time lists her from its third letter, even where a search of games knows the letters as a word, as Will or Mar", () => {
  assert.deepEqual(sweepPlayerNames({ context: CONTEXT, pages: PAGES }), []);
});

test("typing each team's name a key at a time lists its page even with none of its games in the season, or no games at all", () => {
  assert.deepEqual(sweepTeamsWithoutGames({ context: CONTEXT, createContext, pages: PAGES }), []);
});

/**
 * What a search shows as it's typed: its rows, a player's by her name, whether they show over its
 * suggestions, its suggestions, and the line over its games.
 * @param {string} text
 * @param {boolean} [isTyping]
 */
function showTyped(text, isTyping = true) {
  const { rows, isRowsFirst, suggestions, read } = readTypedSearch(text, {
    context: CONTEXT,
    pages: PAGES,
    isTyping,
    isGamesOnly: false,
  });
  return {
    rows: rows.map((row) =>
      row.kind === "player" ? `${row.player.firstName} ${row.player.lastName}` : row.kind,
    ),
    isRowsFirst,
    suggestions: suggestions.map((suggestion) => suggestion.text),
    read: read ? [read.lead, ...read.facts].join(" | ") : null,
  };
}

test("a team's name beside a number, each way fans write it, lists each of its players who wears it, or while it's typed each number it starts, over the team's games", () => {
  assert.deepEqual(sweepPlayerNumbers({ context: CONTEXT, pages: PAGES }), []);
  assert.deepEqual(showTyped("valkyries 2"), {
    rows: ["Kaitlyn Chen", "Veronica Burton", "Cecilia Zandalasini"],
    isRowsFirst: true,
    suggestions: [],
    read: "Valkyries | 47 games",
  });
  assert.deepEqual(showTyped("valkyries 2", false).rows, ["Kaitlyn Chen"]);
});

test("a team's numbered players show over the suggestions, which keep the number, and the team's whole searches come only for its name alone", () => {
  assert.deepEqual(showTyped("valkyries 1"), {
    rows: ["Gabby Williams", "Ashten Prechtel", "Iliana Rupert", "Janelle Salaun", "Tiffany Hayes"],
    isRowsFirst: true,
    suggestions: ["valkyries 1st Round"],
    read: "Valkyries | 47 games",
  });
  assert.deepEqual(showTyped("valkyries"), {
    rows: ["team", "section"],
    isRowsFirst: false,
    suggestions: ["Valkyries next game", "Valkyries playoffs"],
    read: "Valkyries | 47 games",
  });
  assert.deepEqual(showTyped("valkyries 1st round").suggestions, []);
});

test("a number a team's player wears, after words that ask for a time, a day, or a game, finds games and lists no player", () => {
  for (const text of ["valkyries 2pm", "valkyries 2 pm", "valkyries at 2", "valkyries june 11"])
    assert.deepEqual(showTyped(text).rows, [], text);
  assert.deepEqual(showTyped("valkyries game 2").rows, []);
  assert.equal(showTyped("valkyries game 2").read, "Valkyries | Game 2 | 1 game");
});

test("a half-typed team with no games in the season lists its page, is suggested nowhere, and is finished by the Search key", () => {
  const context = createContext(listGamesWithout(CONTEXT, "CON"));
  const { rows, suggestions, games } = readTypedSearch("conn", {
    context,
    pages: PAGES,
    isTyping: true,
    isGamesOnly: false,
  });
  assert.deepEqual(
    rows.map((row) => row.kind),
    ["team", "section"],
  );
  assert.deepEqual([suggestions, games], [[], []]);
  assert.equal(readSentWords("conn", context, PAGES), "Connecticut");
});

test("a half-typed team whose games the words before it rule out leaves the games found so far", () => {
  const [found, expected] = ["yesterday conn", "yesterday"].map((text) =>
    readTypedSearch(text, { context: CONTEXT, pages: PAGES, isTyping: true, isGamesOnly: false }),
  );
  assert.ok(found.games.length > 0);
  assert.deepEqual(
    found.games.map((game) => game.id),
    expected.games.map((game) => game.id),
  );
});

test("with no games in the season, a team's full name keeps its page as its last word is typed", () => {
  const { rows } = readTypedSearch("las vegas ace", {
    context: createContext([]),
    pages: PAGES,
    isTyping: true,
    isGamesOnly: false,
  });
  assert.deepEqual(
    rows.map((row) => row.kind),
    ["team", "section"],
  );
});

// The season's games as the Comets', who the Sun became, would play them at home in Houston.
const COMETS_GAMES = GAMES.map((game) => ({
  ...game,
  away: game.away.team === "CON" ? { ...game.away, team: "HOU" } : game.away,
  home: game.home.team === "CON" ? { ...game.home, team: "HOU" } : game.home,
  arena:
    game.home.team === "CON" ? { name: "Toyota Center", city: "Houston", state: "TX" } : game.arena,
}));
const COMETS_CONTEXT = createContext(COMETS_GAMES, 2027);
const COMETS_PAGES = listSearchPages({
  season: 2027,
  index: readPlayerIndex(),
  isSettingShown: () => true,
});

test("typing each team's and place's name in 2027, with the Comets in the Sun's place, finds what it does in 2026", () => {
  const phrasings = listPhrasings(COMETS_CONTEXT, "liberty");
  const search = { context: COMETS_CONTEXT, pages: COMETS_PAGES };
  assert.deepEqual(sweepPhrasings(phrasings, search), []);
  assert.deepEqual(sweepMisspellings(search), []);
});

test("the Sun is found in 2026 and not in 2027, and the Comets in 2027 and not in 2026, by each one's name and place", () => {
  /** @param {string} text @param {typeof CONTEXT} context @param {typeof PAGES} pages */
  const readFound = (text, context, pages) => {
    const { rows, games, search } = readTypedSearch(text, {
      context,
      pages,
      isTyping: false,
      isGamesOnly: false,
    });
    return {
      hasTeam: rows.some((row) => row.kind === "team"),
      hasGames: games.length > 0,
      isKnown: Boolean(search && (search.teams.length || search.places.length)),
    };
  };
  const found = { hasTeam: true, hasGames: true, isKnown: true };
  const missing = { hasTeam: false, hasGames: false, isKnown: false };
  for (const text of ["sun", "connecticut", "connecticut sun"]) {
    assert.deepEqual(readFound(text, CONTEXT, PAGES), found, text);
    assert.deepEqual(readFound(text, COMETS_CONTEXT, COMETS_PAGES), missing, text);
  }
  for (const text of ["comets", "houston", "houston comets"]) {
    assert.deepEqual(readFound(text, CONTEXT, PAGES), missing, text);
    assert.deepEqual(readFound(text, COMETS_CONTEXT, COMETS_PAGES), found, text);
  }
});

test("search's pages list the teams of the season shown, and none before the page has a season", () => {
  const pages = listSearchPages({ season: null, index: null, isSettingShown: () => true });
  assert.deepEqual(pages.teams, []);
  for (const [season, shown] of /** @type {const} */ ([
    [2026, PAGES],
    [2027, COMETS_PAGES],
  ]))
    assert.deepEqual(
      shown.teams.map((team) => team.code),
      listTeamCodes(season),
    );
});
