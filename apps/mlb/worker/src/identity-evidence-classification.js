import { SEASON_PARAM } from "./mlb.js";
import { LISTED_GAME_TYPES } from "./adapters/feed-games.js";
import { readClubId } from "../../page/js/mlb-ids.js";

/** @param {string} reason */
const describeUnresolved = (reason) => ({ classification: "unresolved", reason });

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
    away,
    home,
    gameType: game.gameType,
    start: game.gameDate,
  };
}

const isAdmittedCompetition = (game) => game.sport === 1 && LISTED_GAME_TYPES.has(game.gameType);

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
  return { matchupAvailable: !!readClubId(evidence.away) && !!readClubId(evidence.home) };
}

/** @param {any} candidate @param {any[]} catalogs @param {number[]} admittedSeasons */
export function classifyCandidate(candidate, catalogs, admittedSeasons) {
  const evidence = [];
  let malformed = false;
  for (const catalog of catalogs) {
    const scope = readCatalogScope(catalog);
    if (!scope) continue;
    for (const game of catalog.games ?? []) {
      if (String(game.gamePk) !== candidate.vendorId) continue;
      const found = readGameEvidence(game, scope);
      if (!found) malformed = true;
      else evidence.push(found);
    }
  }
  if (malformed) return describeUnresolved("incomplete_provider_record");
  if (!evidence.length) return describeUnresolved("independent_identity_unavailable");
  const signatures = new Set(evidence.map((game) => JSON.stringify(game)));
  if (signatures.size !== 1) return describeUnresolved("conflicting_provider_records");
  const game = evidence[0];
  if (!isAdmittedCompetition(game)) {
    return { classification: "excluded competition", reason: "outside_admitted_mlb_competition" };
  }
  if (!admittedSeasons.includes(game.season))
    return describeUnresolved("season_outside_examined_scope");
  const facts = {
    season: game.season,
    date: game.date,
    away: readClubId(game.away),
    home: readClubId(game.home),
    start: game.start,
  };
  if (!facts.away || !facts.home) return describeUnresolved("matchup_not_admitted");
  const comparedFields = [];
  const inconsistentFields = [];
  for (const field of ["season", "date", "away", "home", "start"]) {
    if (candidate.facts?.[field] === undefined) continue;
    if (facts[field] === undefined) return describeUnresolved("provider_fact_unavailable");
    comparedFields.push(field);
    const agrees =
      field === "start"
        ? Number.isFinite(Date.parse(candidate.facts[field])) &&
          Date.parse(candidate.facts[field]) === Date.parse(facts[field])
        : candidate.facts[field] === facts[field];
    if (!agrees) inconsistentFields.push(field);
  }
  if (!comparedFields.length) return describeUnresolved("retained_facts_unavailable");
  const missingRetainedFields = ["season", "date", "away", "home"].filter(
    (field) => candidate.facts?.[field] === undefined,
  );
  if (missingRetainedFields.length)
    return { ...describeUnresolved("retained_facts_incomplete"), missingRetainedFields };
  return {
    classification: inconsistentFields.length ? "inconsistent supported" : "coherent supported",
    comparedFields,
    inconsistentFields,
    missingRetainedFields,
  };
}
