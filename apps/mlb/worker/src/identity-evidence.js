import {
  IDENTITY_AUDIT_VERSION,
  IDENTITY_WORK_PER_RUN,
  IDENTITY_WORK_PER_DAY,
  IDENTITY_WORK_INTERVAL_MS,
  reserveIdentityWork,
} from "../../../../shared/worker/identity-backfill.js";
import {
  IDENTITY_BACKFILL_KEY,
  IDENTITY_COVERAGE_KEY,
  IDENTITY_ERROR_PREFIX,
  nameIdentityEntityPrefix,
  nameIdentityModeKey,
} from "../../../../shared/worker/identity.js";
import { nameFeedKey, nameStoredFeedKey } from "../../../../shared/worker/feed-keeper.js";
import { hashTextInFull } from "../../../../shared/worker/hash-text.js";
import { respondJson, respondMethodNotAllowed } from "../../../../shared/worker/responses.js";
import { forwardToStore } from "../../../../shared/worker/season-store.js";
import { SEASON_PARAM } from "./mlb.js";
import { listMlbRequests } from "./adapters/feed-requests.js";
import { identityPolicy } from "./identity-policy.js";
import { classifyCandidate, readCatalogGameEvidence } from "./identity-evidence-classification.js";

export const IDENTITY_EVIDENCE_PATH = "/identity-evidence";
const SESSION_MS = 15 * 60 * 1000;
const MAX_CATALOG_BYTES = 1_000_000;
const MAX_CATALOG_GAMES = 10_000;
// Admission, catalog reads and the lookahead row share the same reserved slice.
const PAGE_SIZE = Math.max(1, IDENTITY_WORK_PER_RUN - 10);
// Diagnostics cannot consume the allowance retained for required audit and recovery work.
const DIAGNOSTIC_ALLOWANCE_CEILING = IDENTITY_WORK_PER_DAY / 20;
const GAME_PREFIX = nameIdentityEntityPrefix("mlb", "game");
const createCounts = () => ({
  "coherent supported": 0,
  "inconsistent supported": 0,
  "excluded competition": 0,
  unresolved: 0,
});
const describeUnavailable = (reason, status = 503) =>
  respondJson({ available: false, reason, acceptanceEstablished: false }, status);

/** @param {URL} url @param {any} env */
export function forwardIdentityEvidence(url, env) {
  if (!env.ACCESS_CODE || !env.ACCESS_SIGNING_KEY)
    return describeUnavailable("authentication_not_configured");
  return forwardToStore(new Request(url), env, IDENTITY_EVIDENCE_PATH);
}

/** @param {any} value @param {number} limit */
const readCatalogText = (value, limit) =>
  typeof value === "string" && value.length <= limit ? value : null;

/** @param {any} game */
function projectCatalogGame(game) {
  return {
    gamePk: Number.isSafeInteger(game?.gamePk) ? game.gamePk : null,
    gameType: readCatalogText(game?.gameType, 1),
    ...(game?.season !== undefined && { season: readCatalogText(String(game.season), 4) }),
    officialDate: readCatalogText(game?.officialDate, 10),
    gameDate: readCatalogText(game?.gameDate, 40) ?? undefined,
    teams: {
      away: {
        team: {
          id: Number.isSafeInteger(game?.teams?.away?.team?.id) ? game.teams.away.team.id : null,
        },
      },
      home: {
        team: {
          id: Number.isSafeInteger(game?.teams?.home?.team?.id) ? game.teams.home.team.id : null,
        },
      },
    },
  };
}

/** @param {any} record @param {number} at */
async function describeCatalog(record, at, season, requestPath) {
  if (!record?.answer?.data || !Number.isFinite(record.answer.at) || record.answer.at > at)
    return null;
  const days = record.answer.data.dates;
  if (!Array.isArray(days) || days.length > MAX_CATALOG_GAMES) return null;
  const games = [];
  for (const day of days) {
    if (!Array.isArray(day?.games) || day.games.length + games.length > MAX_CATALOG_GAMES)
      return null;
    games.push(...day.games.map(projectCatalogGame));
  }
  const serialized = JSON.stringify({ at: record.answer.at, games });
  if (new TextEncoder().encode(serialized).byteLength > MAX_CATALOG_BYTES) return null;
  let usableGames = 0;
  let unavailableMatchups = 0;
  for (const game of games) {
    const evidence = readCatalogGameEvidence(game, requestPath, season);
    if (!evidence) return null;
    if (evidence.matchupAvailable) usableGames += 1;
    else unavailableMatchups += 1;
  }
  if (!usableGames) return null;
  return {
    digest: await hashTextInFull(serialized),
    at: record.answer.at,
    games,
    unavailableMatchups,
  };
}

/**
 * This diagnostic changes only the shared optional-work reservation, never sports or ledger data.
 * @param {{ storage: any, now: () => number }} context
 */
export function createIdentityEvidenceRead({ storage, now }) {
  /** @type {any} */
  let session = null;
  let queue = Promise.resolve();
  let deferredUntil = 0;
  let revisionChanged = false;
  let admittedRevision = null;

  async function mayCollect(transaction) {
    const progress = await transaction.get(IDENTITY_BACKFILL_KEY);
    const revision = await transaction.get(IDENTITY_COVERAGE_KEY);
    const mode = await transaction.get(nameIdentityModeKey("mlb"));
    revisionChanged = !!session && session.coverageRevision !== (revision ?? null);
    if (revisionChanged) return false;
    admittedRevision = revision ?? null;
    const errors = await transaction.list({ prefix: IDENTITY_ERROR_PREFIX, limit: 1 });
    return (
      progress?.complete === true &&
      progress.version === IDENTITY_AUDIT_VERSION + identityPolicy.auditVersionOffset &&
      (progress.coverageRevision ?? null) === (revision ?? null) &&
      !progress.missingEntries &&
      !progress.missingFacts &&
      !progress.conflicts &&
      errors.size === 0 &&
      (mode ?? "vendor") === "vendor"
    );
  }

  /** @param {any} state */
  async function collectPage(state) {
    return storage.transaction(async (transaction) => {
      const revision = (await transaction.get(IDENTITY_COVERAGE_KEY)) ?? null;
      if (revision !== state.coverageRevision) return { reason: "coverage_changed_restart" };
      const current = await describeCatalog(
        await transaction.get(state.catalogKey),
        now(),
        state.season,
        state.requestPath,
      );
      if (!current || current.digest !== state.catalog.digest) return null;
      const entries = await transaction.list({
        prefix: GAME_PREFIX,
        ...(state.after && { startAfter: state.after }),
        limit: PAGE_SIZE + 1,
      });
      const rows = [...entries];
      const counts = { ...state.counts };
      const reasons = { ...state.reasons };
      for (const [, entry] of rows.slice(0, PAGE_SIZE)) {
        const result =
          entry?.league === "mlb" &&
          entry?.type === "game" &&
          typeof entry.vendors?.mlb === "string"
            ? classifyCandidate(
                { vendorId: entry.vendors.mlb, facts: entry.facts },
                [
                  {
                    provider: "mlb-stats",
                    selection: "configured-season",
                    requestPath: state.requestPath,
                    games: state.catalog.games,
                  },
                ],
                [state.season],
              )
            : { classification: "unresolved" };
        counts[result.classification] += 1;
        if (result.reason) reasons[result.reason] = (reasons[result.reason] ?? 0) + 1;
      }
      const selected = rows.slice(0, PAGE_SIZE);
      return {
        coverageRevision: revision,
        counts,
        reasons,
        examined: state.examined + selected.length,
        after: selected.at(-1)?.[0] ?? state.after,
        exhausted: rows.length <= PAGE_SIZE,
      };
    });
  }

  /** @param {Request} request */
  async function serveEvidence(request) {
    if (request.method !== "GET") return respondMethodNotAllowed(["GET"]);
    const params = new URL(request.url).searchParams;
    if (
      [...params.keys()].some((key) => !["season", "cursor"].includes(key)) ||
      params.getAll("season").length > 1 ||
      params.getAll("cursor").length > 1
    )
      return describeUnavailable("invalid_request", 400);
    const token = params.get("cursor");
    if (token !== null && (!/^[0-9a-f-]{36}$/.test(token) || params.has("season")))
      return describeUnavailable("invalid_request", 400);
    const season = SEASON_PARAM.readNamedSeason(params);
    if (token === null && (season === null || season === undefined))
      return describeUnavailable("season_required", 400);
    if (session && now() - session.lastUsedAt >= SESSION_MS) session = null;
    if (token && (!session || (token !== session.nextToken && token !== session.lastToken)))
      return describeUnavailable("continuation_unavailable", 410);
    if (session) session.lastUsedAt = now();
    if (token && token === session.lastToken)
      return respondJson(
        {
          available: false,
          reason: "continuation_consumed",
          continuation: session.nextToken,
          acceptanceEstablished: false,
        },
        409,
      );
    if (!token && session && !session.exhausted)
      return describeUnavailable("session_in_progress", 409);
    if (now() < deferredUntil) return describeUnavailable("audit_or_allowance_deferred", 429);
    try {
      if (
        !(await reserveIdentityWork(storage, now(), {
          mayReserve: mayCollect,
          maximumUsed: DIAGNOSTIC_ALLOWANCE_CEILING,
        }))
      ) {
        if (revisionChanged) {
          session = null;
          revisionChanged = false;
          return describeUnavailable("coverage_changed_restart", 409);
        }
        deferredUntil = now() + IDENTITY_WORK_INTERVAL_MS;
        return describeUnavailable("audit_or_allowance_deferred", 429);
      }
      deferredUntil = now() + IDENTITY_WORK_INTERVAL_MS;
      if (!token) {
        const requestPath = listMlbRequests(season, now()).seasonGames;
        const catalogKey = nameStoredFeedKey(await nameFeedKey("seasonGames", requestPath));
        const catalog = await describeCatalog(
          await storage.get(catalogKey),
          now(),
          season,
          requestPath,
        );
        if (!catalog) return describeUnavailable("retained_catalog_unavailable");
        session = {
          season,
          requestPath,
          catalogKey,
          catalog,
          lastUsedAt: now(),
          counts: createCounts(),
          reasons: {},
          coverageRevision: admittedRevision,
          examined: 0,
          after: "",
          batches: 0,
        };
      }
      const state = session;
      const result = await collectPage(state);
      if (!result || result.reason) {
        session = null;
        return describeUnavailable(result?.reason ?? "catalog_changed_restart", 409);
      }
      Object.assign(state, result, { batches: state.batches + 1 });
      const nextToken = result.exhausted ? null : crypto.randomUUID();
      const body = {
        available: true,
        examined: result.examined,
        classifications: result.counts,
        reasons: result.reasons,
        continuation: nextToken,
        population: {
          exhausted: result.exhausted,
          coherentSnapshot: state.batches === 1 && result.exhausted,
          consistency: "per_batch_snapshot",
        },
        source: {
          kind: "retained_provider_season_schedule",
          season: state.season,
          capturedAt: state.catalog.at,
          games: state.catalog.games.length,
          unavailableMatchups: state.catalog.unavailableMatchups,
          coverage: "one_configured_season",
          completeness: "not_established",
          freshness: "retained_not_refetched",
        },
        observedAt: now(),
        acceptanceEstablished: false,
      };
      Object.assign(state, { nextToken, lastToken: token });
      return respondJson(body);
    } catch {
      deferredUntil = now() + IDENTITY_WORK_INTERVAL_MS;
      session = null;
      return describeUnavailable("evidence_read_failed");
    }
  }

  /** @param {Request} request */
  return (request) => {
    const response = queue.then(() => serveEvidence(request));
    queue = response.then(
      () => undefined,
      () => undefined,
    );
    return response;
  };
}
