import { SEASON_PARAM } from "../mlb.js";
import { LISTED_GAME_TYPES } from "./feed-games.js";
import { readClubId } from "../../../page/js/mlb-ids.js";

const MAX_CATALOG_BYTES = 2_000_000;
const MAX_CATALOG_GAMES = 10_000;

/** @param {any} catalog */
function readCatalogScope(catalog) {
  if (!catalog || catalog.provider !== "mlb-stats" || catalog.selection !== "configured-season")
    return null;
  if (typeof catalog.requestPath !== "string" || !catalog.requestPath.startsWith("/api/"))
    return null;
  const request = new URL(catalog.requestPath, "https://example.test");
  if (request.pathname !== "/api/v1/schedule") return null;
  if ([...request.searchParams.keys()].some((key) => /gamepks?/i.test(key))) return null;
  const season = Number(request.searchParams.get("season"));
  const sport = Number(request.searchParams.get("sportId"));
  if (
    SEASON_PARAM.readNamedSeason(request.searchParams) !== season ||
    !Number.isInteger(sport) ||
    sport <= 0
  )
    return null;
  return { season, sport };
}

/** @param {any} game @param {any} scope */
function readGameEvidence(game, scope) {
  const date = game.officialDate;
  const away = game.teams?.away?.team?.id;
  const home = game.teams?.home?.team?.id;
  if (!Number.isSafeInteger(game.gamePk) || game.gamePk <= 0) return null;
  if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
  if (!Number.isFinite(Date.parse(date)) || new Date(date).toISOString().slice(0, 10) !== date)
    return null;
  if (
    !Number.isSafeInteger(away) ||
    !Number.isSafeInteger(home) ||
    away <= 0 ||
    home <= 0 ||
    away === home
  )
    return null;
  if (game.season !== undefined && Number(game.season) !== scope.season) return null;
  if (typeof game.gameType !== "string") return null;
  return {
    id: String(game.gamePk),
    season: scope.season,
    sport: scope.sport,
    date,
    away: readClubId(away),
    home: readClubId(home),
    awaySourceId: away,
    homeSourceId: home,
    gameType: game.gameType,
    start: game.gameDate,
  };
}

export const isAdmittedCompetition = (game) =>
  game.sport === 1 && LISTED_GAME_TYPES.has(game.gameType);

/** @param {any} game @param {string} requestPath @param {number} season */
export function readCatalogGameEvidence(game, requestPath, season) {
  const scope = readCatalogScope({
    provider: "mlb-stats",
    selection: "configured-season",
    requestPath,
  });
  if (!scope || scope.season !== season) return null;
  const evidence = readGameEvidence(game, scope);
  if (!evidence || !isAdmittedCompetition(evidence)) return null;
  return { matchupAvailable: !!evidence.away && !!evidence.home };
}

/** @param {any} record @param {number} at */
export function readCatalog(record, at) {
  if (!Number.isFinite(record?.answer?.at) || record.answer.at > at) return null;
  const data = record.answer.data;
  if (!Array.isArray(data?.dates) || data.dates.length > MAX_CATALOG_GAMES) return null;
  if (new TextEncoder().encode(JSON.stringify(data)).byteLength > MAX_CATALOG_BYTES) return null;
  const games = [];
  for (const day of data.dates) {
    if (!Array.isArray(day?.games) || games.length + day.games.length > MAX_CATALOG_GAMES)
      return null;
    games.push(...day.games);
  }
  return games.length ? { at: record.answer.at, games } : null;
}

/** @param {any[]} games @param {string} id */
export function describeRoles(games, id) {
  const clubs = new Set();
  let game = false;
  let starter = false;
  for (const row of games) {
    const isGame = Number.isSafeInteger(row?.gamePk) && String(row.gamePk) === id;
    if (isGame) game = true;
    for (const side of [row?.teams?.away, row?.teams?.home]) {
      const isStarter =
        Number.isSafeInteger(side?.probablePitcher?.id) && String(side.probablePitcher.id) === id;
      if (isStarter) starter = true;
      if (isGame || isStarter) {
        const club = readClubId(side?.team?.id);
        if (club) clubs.add(club);
      }
    }
  }
  return { game, starter, clubs: [...clubs].sort() };
}

/** @param {any} catalog @param {string} id */
export function readIndependentEvidence(catalog, id) {
  const scope = readCatalogScope(catalog);
  const evidence = [];
  let malformed = false;
  if (scope) {
    for (const game of catalog.games ?? []) {
      if (String(game?.gamePk) !== id) continue;
      const found = readGameEvidence(game, scope);
      if (!found) malformed = true;
      else evidence.push(found);
    }
  }
  return { evidence, malformed };
}
