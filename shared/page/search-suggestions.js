// What a search offers as it's typed, and before anything is. The word being typed is finished
// first, even with one letter wrong once nothing starts as typed, a name teams share, like "Los
// Angeles", before each of them, a team before a place or a date, and the team that plays soonest
// before another that starts the same; after a joining word like "in" or "at", the words that can
// follow it; then whole searches built on a team it already names, two at most, which fit where the
// season stands: its next game while it has one, its playoffs while they're on, and its last game
// once it's done. A team's name that is also a place, like "New York", has the games played there as
// its other reading when they're other games than the team's. Nothing is offered that would find no
// games, though a word can be finished into a name that finds none. Runs in the page and in Node, so
// it uses no DOM.

import { shiftMonth } from "./days.js";
import { isPlayedBy } from "./game-clubs.js";
import { nameMonth } from "./search-dates.js";
import {
  describeCount,
  findSearchGames,
  isAskingNothing,
  isGameInPlace,
  isTownMeaning,
  listPlaceTeams,
  readSearch,
} from "./game-search.js";
import { findNeverShownWords } from "./league-words.js";
import {
  findForgivenStarts,
  findKind,
  hasKind,
  normalizeText,
  readTokens,
} from "./search-words.js";

/** @typedef {import("./game-search.js").SearchContext} SearchContext */
/** @typedef {import("./search-words.js").Meaning} Meaning */
/**
 * A suggestion: the whole search it would run, what marks its row, a detail at its end, like the
 * days a date covers or how many games a place has, and, for a word it finishes, the typed words it
 * finishes, which may start before the last, as "los ange" does "Los Angeles", and whether it
 * finishes them with one letter wrong, as "mation" does "Nationals".
 * @typedef {{ text: string, mark: { kind: "team", code: string } | { kind: "date" | "place" | "search" }, detail: string, finished?: string, isForgiven?: boolean }} Suggestion
 */
/** @typedef {Omit<Suggestion, "detail">} FinishedWord */
/** @typedef {{ text: string, meaning: Meaning | null, finished?: string, isForgiven?: boolean }} Candidate */

const SUGGESTION_COUNT = 4;
// Whole searches sit over the pages and games a search finds, so only a couple show.
const WHOLE_SEARCH_COUNT = 2;
// After "in", a couple of places, then the months, so both kinds show.
const PLACE_COUNT = 2;
export const EXAMPLE_COUNT = 5;

// The kinds of word a typed one can finish into, in the order they're offered.
const FINISHED_KINDS = [
  "team",
  "starter",
  "place",
  "range",
  "month",
  "weekday",
  "weekdays",
  "group",
  "round",
  "kind",
  "state",
  "pick",
  "side",
  "time",
  "landmark",
];
// After "in", only a place or a month fits, and after "at" or "vs", a team, or home.
const KINDS_AFTER = { in: ["place", "month"], at: ["team", "side"], vs: ["team"] };
const DATE_KINDS = new Set(["range", "month", "weekday", "weekdays", "time", "landmark"]);
const NAME_KINDS = new Set(["team", "starter", "place", "month", "weekday", "round", "group"]);
// What a suggestion writes only by a name of its own, never by another word a search reads for it.
const OWN_NAME_KINDS = new Set(["team", "place"]);
// The names a half-typed team or place with no games gives way to: never a team to its own
// ballpark, as the Yankees to Yankee Stadium, nor either to a starter, as Philadelphia to Phillips.
/** @type {Record<string, Set<string>>} */
const GIVES_WAY_TO = { team: new Set(["team"]), place: OWN_NAME_KINDS };

/**
 * The search's own words as typed, each with where it starts.
 * @param {string} text
 */
const listTypedWords = (text) =>
  [...text.matchAll(/\S+/g)].map((match) => ({ word: match[0], at: match.index ?? 0 }));

/**
 * What a search finds.
 * @param {string} text
 * @param {SearchContext} context
 */
function findGames(text, context) {
  const search = readSearch(text, context);
  return { search, found: findSearchGames(search, context) };
}

/** @typedef {(text: string) => ReturnType<typeof findGames>} GameFinder */

/**
 * Finds each search's games once, however many times a key press asks for them.
 * @param {SearchContext} context
 * @returns {GameFinder}
 */
export function createGameFinder(context) {
  /** @type {Map<string, ReturnType<typeof findGames>>} */
  const results = new Map();
  return (text) => {
    const result = results.get(text) ?? findGames(text, context);
    results.set(text, result);
    return result;
  };
}

/**
 * When a team next plays, or last did, against another team when one is named, for offering the
 * soonest first.
 * @param {SearchContext} context
 * @param {string} code
 * @param {string | null} [rival]
 */
function readNextStart(context, code, rival = null) {
  const games = context.games.filter(
    (game) => isPlayedBy(game, code) && (!rival || isPlayedBy(game, rival)),
  );
  const next = games.find((game) => game.state !== "final");
  return next ? next.startMs : Number.MAX_SAFE_INTEGER - (games.at(-1)?.startMs ?? 0);
}

/**
 * The joining word a search's last word is, as read: "in", "at", or "vs", or null.
 * @param {string} word
 * @param {SearchContext} context
 */
function readJoin(word, context) {
  const meanings = context.dictionary.get(normalizeText(word)) ?? [];
  if (meanings.some((meaning) => meaning.kind === "in")) return "in";
  return (
    meanings.find((meaning) => meaning.kind === "join" && meaning.value !== "or")?.value ?? null
  );
}

/**
 * How a finished word is written: its name, or, when that doesn't start as typed, the name its
 * meaning writes for the phrase, like "Los Angeles Dodgers". A team or a place a search reads
 * from another word, like a nickname, is written by its own name, as "jays" is the Blue Jays, and
 * so is a word the league never shows, as the WNBA never shows "postseason".
 * @param {string} phrase
 * @param {Meaning} meaning
 * @param {string} fragment
 * @param {string[]} neverShown
 */
function writeFinished(phrase, meaning, fragment, neverShown) {
  if (normalizeText(meaning.display).startsWith(fragment)) return meaning.display;
  if (findNeverShownWords(phrase, neverShown).length) return meaning.display;
  if (meaning.written) return meaning.written;
  if (OWN_NAME_KINDS.has(meaning.kind)) return meaning.display;
  if (!NAME_KINDS.has(meaning.kind)) return phrase;
  return phrase.replace(/\b[a-z]/g, (letter) => letter.toUpperCase());
}

/** @param {Meaning} meaning */
const nameMeaning = (meaning) => `${meaning.kind}:${JSON.stringify(meaning.value)}`;

/**
 * What a finished phrase means, each of the kinds that fit, and whether it's a city: the place
 * when it names a team as well, as "Boston" and "Los Angeles" do, since a city reads as the games
 * played there; each team that shares it when it names no place, as "Sox" does; and otherwise its
 * first meaning.
 * @param {Meaning[]} meanings
 * @param {string[]} kinds
 * @returns {{ meaning: Meaning, isCity: boolean }[]}
 */
function listFinishedMeanings(meanings, kinds) {
  const fitting = meanings.filter((meaning) => kinds.includes(meaning.kind) && meaning.display);
  const teams = fitting.filter((meaning) => meaning.kind === "team");
  const town = fitting.find(isTownMeaning);
  if (teams.length && town) return [{ meaning: town, isCity: true }];
  if (teams.length > 1) return teams.map((meaning) => ({ meaning, isCity: false }));
  return fitting.slice(0, 1).map((meaning) => ({ meaning, isCity: false }));
}

/**
 * How well a finished word names what it means: one that starts as typed first, then its own name,
 * as "boston" finishes into "Boston Red Sox" and "jay" into "Blue Jays".
 * @param {string} written
 * @param {Meaning} meaning
 * @param {string} fragment
 */
const rateName = (written, meaning, fragment) =>
  (normalizeText(written).startsWith(fragment.trim()) ? 2 : 0) +
  (written === meaning.display ? 1 : 0);

/**
 * Each of the phrases a typed fragment starts, written whole: a city before the teams that play
 * there, then a team by a name as typed before one by its own name, and the one that plays soonest
 * first.
 * @param {[string, Meaning[]][]} phrases
 * @param {string} fragment the last word or two, as read
 * @param {string[]} kinds
 * @param {SearchContext} context
 */
function writeFinishedWords(phrases, fragment, kinds, context) {
  /** @type {Map<string, { written: string, meaning: Meaning, rating: number, isCity: boolean }>} */
  const words = new Map();
  for (const [phrase, meanings] of phrases) {
    for (const { meaning, isCity } of listFinishedMeanings(meanings, kinds)) {
      const written = writeFinished(phrase, meaning, fragment, context.terms.words.neverShown);
      const rating = rateName(written, meaning, fragment);
      const kept = words.get(nameMeaning(meaning));
      const best = !kept || rating > kept.rating ? { written, meaning, rating } : kept;
      words.set(nameMeaning(meaning), { ...best, isCity: isCity || !!kept?.isCity });
    }
  }
  const readSoonest = (/** @type {Meaning} */ meaning) =>
    meaning.kind === "team" ? readNextStart(context, meaning.value) : 0;
  return [...words.values()].sort(
    (first, second) =>
      Number(second.isCity) - Number(first.isCity) ||
      kinds.indexOf(first.meaning.kind) - kinds.indexOf(second.meaning.kind) ||
      second.rating - first.rating ||
      readSoonest(first.meaning) - readSoonest(second.meaning),
  );
}

/**
 * Each word the dictionary knows that a typed fragment starts, written whole, or, when none does and
 * it starts no other name, each it starts with one letter wrong, and whether those are the ones.
 * @param {string} fragment the last word or two, as read
 * @param {string[]} kinds
 * @param {SearchContext} context
 * @param {(word: string) => boolean} startsOtherName
 */
function listFinishedWords(fragment, kinds, context, startsOtherName) {
  const starting = [...context.dictionary].filter(
    ([phrase]) => phrase !== fragment && phrase.startsWith(fragment),
  );
  const finished = writeFinishedWords(starting, fragment, kinds, context);
  if (finished.length || startsOtherName(fragment)) return { finished, isForgiven: false };
  const forgiven = findForgivenStarts(fragment, context.dictionary);
  return { finished: writeFinishedWords(forgiven, fragment, kinds, context), isForgiven: true };
}

/**
 * The word being typed, finished, or, after a space, the name its words start, as "los " starts
 * Los Angeles, unless it's a joining word already whole, or ends a phrase already whole that
 * nothing longer starts, as "weekend" does "this weekend".
 * @param {string} text
 * @param {SearchContext} context
 * @param {(word: string) => boolean} [startsOtherName] whether a word starts a name the search
 *   finds apart from its games, like a player's, which then finishes no name with one letter wrong
 * @returns {Candidate[]}
 */
export function listFinishingCandidates(text, context, startsOtherName = () => false) {
  const typed = listTypedWords(text);
  if (readJoin(typed.at(-1)?.word ?? "", context)) return [];
  const space = /\s$/.test(text) ? " " : "";
  for (const length of [2, 1]) {
    if (typed.length < length) continue;
    const start = typed[typed.length - length];
    const before = typed[typed.length - length - 1];
    const kinds = KINDS_AFTER[before ? readJoin(before.word, context) : ""] ?? FINISHED_KINDS;
    const head = text.slice(0, start.at);
    const fragment = normalizeText(text.slice(start.at));
    const { finished, isForgiven } = listFinishedWords(
      `${fragment}${space}`,
      kinds,
      context,
      startsOtherName,
    );
    if (finished.length)
      return finished.map(({ written, meaning }) => ({
        text: `${head}${written}`,
        meaning,
        finished: text.slice(start.at),
        isForgiven,
      }));
    if (context.dictionary.has(fragment)) return [];
  }
  return [];
}

/**
 * How many months a season's days reach, counting its first and last.
 * @param {string} first "YYYY-MM-DD"
 * @param {string} last "YYYY-MM-DD"
 */
const countMonthsReached = (first, last) =>
  (Number(last.slice(0, 4)) - Number(first.slice(0, 4))) * 12 +
  Number(last.slice(5, 7)) -
  Number(first.slice(5, 7)) +
  1;

/**
 * The months the season is played in, in order from the current one on, then the ones gone by,
 * each by the name a search reads. Outside the season, they start at the first month after
 * today's, or at the season's first.
 * @param {SearchContext} context
 * @returns {Meaning[]}
 */
function listSeasonMonths(context) {
  const months = Array.from(
    { length: countMonthsReached(context.seasonStart, context.seasonEnd) },
    (_, index) => shiftMonth(context.seasonStart, index),
  );
  const now = Number(context.today.slice(5, 7));
  const current = months.findIndex(({ month }) => month === now);
  const later = months.findIndex(({ month }) => month > now);
  const start = [current, later].find((index) => index >= 0) ?? months.length;
  return [...months.slice(start), ...months.slice(0, start)].map(({ month }) => ({
    kind: "month",
    value: month,
    display: nameMonth(month),
  }));
}

/**
 * The places a search could go on to, the ones with the most of its games first, leaving out its
 * team's own city, which "at home" offers.
 * @param {string} head the search so far
 * @param {string | null} team the one team the search names
 * @param {SearchContext} context
 * @returns {Meaning[]}
 */
function listBusiestPlaces(head, team, context) {
  const games = findGames(head, context).found.games;
  const home = team && context.teamsByCode.get(team)?.homeCity;
  return context.terms.places
    .filter((place) => !place.isArena && !place.cities.includes(home))
    .map((place) => ({
      meaning: { kind: "place", value: place, display: place.name },
      count: games.filter((game) => isGameInPlace(place, game, context)).length,
    }))
    .filter(({ count }) => count)
    .sort((first, second) => second.count - first.count)
    .slice(0, PLACE_COUNT)
    .map(({ meaning }) => meaning);
}

/**
 * What can follow a joining word: after "in", the busiest places, then the months; after "at",
 * each team, the one the search's team meets soonest first, and home; after "vs", each team.
 * @param {string} join
 * @param {string} head the search before its joining word
 * @param {SearchContext} context
 * @returns {Meaning[]}
 */
function listNextWords(join, head, context) {
  const rival = findOnlyTeam(head, context);
  const teams = context.terms.teams
    .filter((team) => team.code !== rival)
    .map((team) => ({ team, start: readNextStart(context, team.code, rival) }))
    .sort((first, second) => first.start - second.start)
    .map(({ team }) => ({ kind: "team", value: team.code, display: team.name }));
  const words = {
    in: () => [...listBusiestPlaces(head, rival, context), ...listSeasonMonths(context)],
    at: () => [...teams, { kind: "side", value: "home", display: "home" }],
    vs: () => teams,
  };
  return words[join]?.() ?? [];
}

/**
 * After a joining word, each word that can follow it.
 * @param {string} text
 * @param {SearchContext} context
 * @returns {Candidate[]}
 */
function listFollowingCandidates(text, context) {
  const last = listTypedWords(text).at(-1);
  const join = last ? readJoin(last.word, context) : null;
  if (!last || !join) return [];
  const head = text.slice(0, last.at).trimEnd();
  return listNextWords(join, head, context).map((meaning) => ({
    text: `${text.trimEnd()} ${meaning.display}`,
    meaning,
  }));
}

/**
 * The opponent a team plays next, or last did.
 * @param {SearchContext} context
 * @param {string} code
 */
function findOpponent(context, code) {
  const games = context.games.filter((game) => isPlayedBy(game, code) && game.away && game.home);
  const game = games.find((each) => each.state !== "final") ?? games.at(-1);
  return game ? (game.away === code ? game.home : game.away) : null;
}

/**
 * The one team a search names and nothing else, or null.
 * @param {string} text
 * @param {SearchContext} context
 */
function findOnlyTeam(text, context) {
  const search = readSearch(text, context);
  const [team] = search.teams;
  const isOnlyTeam =
    search.teams.length === 1 &&
    team.codes.length === 1 &&
    !search.skipped.length &&
    isAskingNothing({ ...search, teams: [] });
  return isOnlyTeam ? team.codes[0] : null;
}

/**
 * The one starter a search names and nothing else, or null.
 * @param {string} text
 * @param {SearchContext} context
 */
function findOnlyStarter(text, context) {
  const search = readSearch(text, context);
  const [starter] = search.starters;
  const isOnly =
    search.starters.length === 1 &&
    !search.teams.length &&
    !search.skipped.length &&
    !search.pick &&
    !search.ranges.length;
  return isOnly ? starter : null;
}

/**
 * Whole searches about the one starter a search names: his next start, once it's announced, and
 * his last.
 * @param {string} text
 * @param {SearchContext} context
 * @returns {Candidate[]}
 */
function listStarterSearchCandidates(text, context) {
  const starter = findOnlyStarter(text, context);
  if (!starter) return [];
  return [`${starter.name} next start`, `${starter.name} last start`].map((search) => ({
    text: search,
    meaning: null,
  }));
}

/**
 * Whole searches about the one team a search names, fitting where the season stands.
 * @param {string} text
 * @param {SearchContext} context
 * @returns {Candidate[]}
 */
function listTeamSearchCandidates(text, context) {
  const code = findOnlyTeam(text, context);
  if (!code) return [];
  const team = context.teamsByCode.get(code)?.name ?? code;
  const games = context.games.filter((game) => isPlayedBy(game, code));
  const hasNext = games.some((game) => game.state !== "final");
  const isInPlayoffs = games.some((game) => game.kind === "playoffs" && game.state !== "final");
  const opponent = findOpponent(context, code);
  const opponentName = opponent && context.teamsByCode.get(opponent)?.name;
  return [
    hasNext ? `${team} next game` : `${team} last game`,
    isInPlayoffs && `${team} playoffs`,
    `${team} at home`,
    opponentName && `${team} vs ${opponentName}`,
  ]
    .filter(Boolean)
    .map((search) => ({ text: search, meaning: null }));
}

/**
 * What marks the row of a suggestion with this meaning, a team's by its dot.
 * @param {Meaning | null} meaning
 * @returns {Suggestion["mark"]}
 */
function chooseMark(meaning) {
  if (meaning?.kind === "team") return { kind: "team", code: meaning.value };
  if (meaning?.kind === "place") return { kind: "place" };
  return { kind: meaning && DATE_KINDS.has(meaning.kind) ? "date" : "search" };
}

/**
 * The detail at the end of a suggestion's row: a place's or a month's games, or a date's days.
 * @param {Meaning | null} meaning
 * @param {ReturnType<typeof findGames>} result
 */
function describeDetail(meaning, { search, found }) {
  if (meaning?.kind === "place" || meaning?.kind === "month")
    return describeCount(found.games.length);
  if (meaning && DATE_KINDS.has(meaning.kind)) return search.ranges.at(-1)?.label ?? "";
  return "";
}

/**
 * Each candidate that finds a game and differs from what's typed, once, as a row.
 * @param {Candidate[]} candidates
 * @param {string} text
 * @param {GameFinder} findOnce
 * @returns {Suggestion[]}
 */
function listUseful(candidates, text, findOnce) {
  const seen = new Set([normalizeText(text)]);
  const useful = [];
  let wholeSearches = 0;
  for (const candidate of candidates) {
    const key = normalizeText(candidate.text);
    const isWholeSearch = !candidate.meaning;
    if (seen.has(key) || (isWholeSearch && wholeSearches === WHOLE_SEARCH_COUNT)) continue;
    seen.add(key);
    const result = findOnce(candidate.text);
    if (!result.found.games.length) continue;
    const finished = candidate.finished
      ? { finished: candidate.finished, isForgiven: !!candidate.isForgiven }
      : {};
    useful.push({
      text: candidate.text,
      ...finished,
      mark: chooseMark(candidate.meaning),
      detail: describeDetail(candidate.meaning, result),
    });
    if (isWholeSearch) wholeSearches += 1;
    if (useful.length === SUGGESTION_COUNT) break;
  }
  return useful;
}

/**
 * What the word being typed is finished into: the first that finds a game, as the first suggestion
 * is, or the first of all when none does, since a team with no games in the season still has its
 * page. A team or a place gives way only to a name in `GIVES_WAY_TO`.
 * @param {Candidate[]} candidates
 * @param {GameFinder} findOnce
 * @returns {FinishedWord | null}
 */
export function finishTypedWord(candidates, findOnce) {
  const [first] = candidates;
  if (!first) return null;
  const rivalKinds = GIVES_WAY_TO[first.meaning?.kind ?? ""];
  const chosen =
    candidates.find(
      (candidate) =>
        (!rivalKinds || rivalKinds.has(candidate.meaning?.kind ?? "")) &&
        findOnce(candidate.text).found.games.length > 0,
    ) ?? first;
  const { meaning, finished, isForgiven } = chosen;
  return { text: chosen.text, mark: chooseMark(meaning), finished, isForgiven };
}

/**
 * Suggestions as a search is typed: its word finished, or what can follow its joining word, with
 * whole searches on its one team right after the word that names it.
 * @param {string} text
 * @param {SearchContext} context
 * @param {Candidate[]} [finishing] what `listFinishingCandidates` lists for the words
 * @param {GameFinder} [findOnce]
 * @returns {Suggestion[]}
 */
export function listSuggestions(
  text,
  context,
  finishing = listFinishingCandidates(text, context),
  findOnce = createGameFinder(context),
) {
  if (!text.trim()) return [];
  const [first, ...others] = [...finishing, ...listFollowingCandidates(text, context)];
  const searches = [
    ...listTeamSearchCandidates(first?.text ?? text, context),
    ...listStarterSearchCandidates(first?.text ?? text, context),
  ];
  return listUseful([first, ...searches, ...others].filter(Boolean), text, findOnce);
}

/**
 * The league's example searches that find a game, to offer before anything is typed, as many as
 * there's `room` for.
 * @param {SearchContext} context
 * @param {number} [room]
 */
export const listExamples = (context, room = EXAMPLE_COUNT) =>
  context.terms.examples
    .filter((example) => findGames(example, context).found.games.length)
    .slice(0, room);

/**
 * A search's word as another reading writes it: a name, like a team's or a month's, by its own
 * name, and anything else as read.
 * @param {import("./search-words.js").Token} token
 */
function writeToken(token) {
  const [meaning] = token.meanings;
  const isName = token.meanings.length === 1 && NAME_KINDS.has(meaning.kind) && meaning.display;
  return isName ? meaning.display : token.text;
}

/**
 * The teams a place's games could also mean, as "New York" means the Yankees' and the Mets' as
 * well as the games played there, the one that plays soonest first.
 * @param {import("./search-words.js").Token} token
 * @param {SearchContext} context
 * @returns {string[]}
 */
function listPlaceTeamNames(token, context) {
  const place = findKind(token, "place");
  if (!place) return [];
  return listPlaceTeams(place.value, context)
    .sort(
      (first, second) => readNextStart(context, first.code) - readNextStart(context, second.code),
    )
    .map((team) => team.name);
}

/**
 * The other ways to read a search whose words name a place: the same search with each team whose
 * arena is there in its place, when it finds games, and other games than the words as read do.
 * @param {string} text
 * @param {SearchContext} context
 * @returns {Suggestion[]}
 */
export function listOtherReadings(text, context) {
  const tokens = readTokens(text, context.dictionary);
  const asRead = new Set(findGames(text, context).found.games);
  return tokens.flatMap((token, index) => {
    const isAfterIn = hasKind(tokens[index - 1], "in");
    if (isAfterIn) return [];
    return listPlaceTeamNames(token, context).flatMap((team) => {
      const reading = tokens.map((each, at) => (at === index ? team : writeToken(each))).join(" ");
      const { found } = findGames(reading, context);
      const isSameGames =
        found.games.length === asRead.size && found.games.every((game) => asRead.has(game));
      if (!found.games.length || isSameGames) return [];
      return [
        { text: reading, mark: { kind: "search" }, detail: describeCount(found.games.length) },
      ];
    });
  });
}
