import { SEASON_PARAM } from "../mlb.js";
import { LISTED_GAME_TYPES, normalizeGame, listScheduledGames } from "./feed-games.js";
import { listSeasonListings } from "./feed-schedule.js";
import { readClubId, readMlbTeamId } from "../../../page/js/mlb-ids.js";
import { ROTATION_KEY_PREFIX } from "./rotations.js";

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
  if (
    game.gameDate !== undefined &&
    (typeof game.gameDate !== "string" || !Number.isFinite(Date.parse(game.gameDate)))
  )
    return null;
  const normalized = normalizeGame(game);
  if (normalized.season !== scope.season) return null;
  return {
    id: normalized.id,
    season: normalized.season,
    sport: scope.sport,
    date: normalized.date,
    away: normalized.away.id,
    home: normalized.home.id,
    awaySourceId: away,
    homeSourceId: home,
    gameType: normalized.type,
    start: normalized.start,
  };
}

export const isAdmittedCompetition = (game) =>
  game.sport === 1 && LISTED_GAME_TYPES.has(game.gameType);

/** @param {any} record @param {number} at @param {string} requestPath @param {number} season */
export function readCatalog(record, at, requestPath, season) {
  if (record?.failedAt !== undefined) return null;
  if (!Number.isFinite(record?.answer?.at) || record.answer.at < 0 || record.answer.at > at)
    return null;
  const scope = readCatalogScope({
    provider: "mlb-stats",
    selection: "configured-season",
    requestPath,
  });
  if (!scope || scope.season !== season || scope.sport !== 1) return null;
  const data = record.answer.data;
  if (!Array.isArray(data?.dates)) return null;
  if (new TextEncoder().encode(JSON.stringify(data)).byteLength > MAX_CATALOG_BYTES) return null;
  const games = [];
  for (const day of data.dates) {
    if (!Array.isArray(day?.games) || games.length + day.games.length > MAX_CATALOG_GAMES)
      return null;
    if (
      typeof day.date !== "string" ||
      !/^\d{4}-\d{2}-\d{2}$/.test(day.date) ||
      !Number.isFinite(Date.parse(day.date)) ||
      new Date(day.date).toISOString().slice(0, 10) !== day.date
    )
      return null;
    for (const game of day.games) {
      const evidence = game && readGameEvidence(game, scope);
      if (!evidence || !isAdmittedCompetition(evidence)) return null;
      games.push({ ...game, listingDate: day.date });
    }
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
  if (evidence.length > 1) {
    const stable = evidence.map(({ start, ...rest }) => JSON.stringify(rest));
    if (new Set(stable).size !== 1) return { evidence, malformed };
  }
  if (evidence.length && !malformed) {
    const response = {
      dates: (catalog.games ?? []).map((game) => ({
        date: game.listingDate ?? game.officialDate,
        games: [game],
      })),
    };
    const listings = listSeasonListings(response);
    const latest = listScheduledGames({ dates: [{ games: listings }] }).find(
      (game) => game.id === id,
    );
    const fallback = listings.filter((game) => String(game.gamePk) === id).at(-1);
    const normalized = latest ?? (fallback && normalizeGame(fallback));
    if (normalized)
      return {
        evidence: [
          {
            ...evidence.at(-1),
            season: normalized.season,
            date: normalized.date,
            start: normalized.start,
            away: normalized.away.id,
            home: normalized.home.id,
          },
        ],
        malformed,
      };
  }
  return { evidence, malformed };
}

/** @param {string} key @param {any} rotation */
export function readRotationScope(key, rotation) {
  const match = key.startsWith(ROTATION_KEY_PREFIX)
    ? /^(\d{4})-([A-Z]+)$/.exec(key.slice(ROTATION_KEY_PREFIX.length))
    : null;
  if (
    !match ||
    !readMlbTeamId(match[2]) ||
    rotation?.club !== match[2] ||
    !Array.isArray(rotation.games) ||
    rotation.games.length > 1000
  )
    return null;
  if (rotation.games.some((row) => !Number.isSafeInteger(row?.id) || row.id <= 0)) return null;
  const season = Number(match[1]);
  if (SEASON_PARAM.readNamedSeason(new URLSearchParams({ season: match[1] })) !== season)
    return null;
  const ids = [
    ...new Set(
      rotation.games
        .filter((row) => Number.isSafeInteger(row?.id) && row.id > 0)
        .map((row) => String(row.id)),
    ),
  ].sort();
  return { season, ids, rows: rotation.games.length };
}

/** @param {string[]} ids @param {any[]} catalogs */
export function selectRotationCandidates(ids, catalogs) {
  const games = new Set();
  for (const catalog of catalogs) {
    const scope = readCatalogScope(catalog);
    if (!scope) continue;
    for (const game of catalog.games) {
      const evidence = readGameEvidence(game, scope);
      if (evidence && isAdmittedCompetition(evidence)) games.add(evidence.id);
    }
  }
  return [...ids.filter((id) => games.has(id)), ...ids.filter((id) => !games.has(id))];
}
