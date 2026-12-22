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
  listPhrasings,
  sweepMisspellings,
  sweepPhrasings,
  sweepPlayerNames,
  sweepPlayerNumbers,
  sweepTeamsWithoutGames,
} from "../../../tests/search-sweep.js";
import { listSeasonGames } from "../page/js/snapshot.js";
import { listSearchPages } from "../page/js/search-pages.js";
import { createSearchTerms, readSearchGame } from "../page/js/search-terms.js";
import { AFTERNOON_NOW, readAfternoonSeason, readWholeSeason } from "./season-fixtures.js";
import { readPlayerIndex } from "./player-fixtures.js";

// The season on the afternoon of September 30, with its whole schedule from the next day's
// recording, and every team's roster on October 13.
const NOW = Date.parse(AFTERNOON_NOW);
const SEASON = readAfternoonSeason();
const SCHEDULE = readWholeSeason().schedule;
const GAMES = listSeasonGames(SEASON, { games: SCHEDULE });
const TERMS = createSearchTerms({ games: GAMES, standings: SEASON.standings });
const CONTEXT = createSearchContext({
  terms: TERMS,
  dictionary: createSearchDictionary(TERMS),
  games: listSearchGames(GAMES, (game) => readSearchGame(game, null)),
  now: NOW,
});
const PAGES = listSearchPages({ index: readPlayerIndex(), isSettingShown: () => true });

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

test("typing each team's name a key at a time lists its page even with none of its games in the season", () => {
  assert.deepEqual(sweepTeamsWithoutGames({ context: CONTEXT, pages: PAGES }), []);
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
  const context = {
    ...CONTEXT,
    games: CONTEXT.games.filter((game) => game.away !== "CON" && game.home !== "CON"),
  };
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

test("with no games in the season, the Search key keeps words that find a page over an arena's name", () => {
  assert.equal(readSentWords("sta", { ...CONTEXT, games: [] }, PAGES), "sta");
});

test("with no games in the season, a team's full name keeps its page as its last word is typed", () => {
  const { rows } = readTypedSearch("las vegas ace", {
    context: { ...CONTEXT, games: [] },
    pages: PAGES,
    isTyping: true,
    isGamesOnly: false,
  });
  assert.deepEqual(
    rows.map((row) => row.kind),
    ["team", "section"],
  );
});
