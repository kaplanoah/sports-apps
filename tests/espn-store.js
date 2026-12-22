import { createDurableObjectContext } from "./durable-object-context.js";
import { ESPN_VENDOR } from "../shared/worker/espn-adapter.js";
import { createIdentityLookup } from "../shared/worker/identity.js";

/** @typedef {ReturnType<typeof import("./espn-fake.js").createFakeEspn>} FakeEspn */

/**
 * @typedef {object} SnapshotLoaderOptions
 * @property {typeof fetch} fetchImpl
 * @property {() => number} now
 * @property {any} storage
 * @property {(key: string) => Promise<any>} [readDoc]
 * @property {ReturnType<typeof createIdentityLookup>} [identityLookup]
 */

/**
 * A league that reads its season from ESPN with the shared basketball loader, and what its
 * recorded season holds.
 * @typedef {object} EspnLeague
 * @property {string} name the league's identities' name
 * @property {ReturnType<typeof import("../shared/worker/espn-basketball.js").createEspnBasketball>} league
 * @property {(season: number) => string[]} listSeasonMonths
 * @property {(options?: { months?: Record<string, any> }) => FakeEspn} createFakeEspn
 * @property {(id: string, start: string, options?: { score?: [string, string] }) => any} createMonth
 * @property {(now: number) => Record<string, any>} rewindSeason
 * @property {(options: SnapshotLoaderOptions) => { loadSnapshot: (season: number, options?: { verify?: boolean }) => Promise<any> }} createStoreLoader
 *   the loader the league's store makes
 * @property {new (ctx: any, env: any, options: any) => any} SeasonStore the league's store
 * @property {number} season the recorded season
 * @property {number} espnYear the year ESPN names the recorded season's standings by
 * @property {number} duringFinals a time the day after the Finals opener, Eastern
 * @property {[string, string]} finalsDays that day's and the day before's scoreboards, by ESPN's date
 * @property {number} afterSeason a time after the Finals, before the next season's schedule
 * @property {{ season: number, start: string, away: string, home: string }} nextSeason the next
 *   season's first game, as `createMonth` names its teams
 * @property {Record<string, string>} standingsTables each of ESPN's standings tables the league
 *   reads, by its request's kind, with the failure it names
 * @property {{ series: number, standings: number, schedule: number }} counts the recorded season's
 */

/**
 * The store's identities over a Durable Object's storage, ESPN naming each record natively.
 * @param {EspnLeague} espnLeague
 * @param {any} storage
 */
export const createLeagueIdentities = (espnLeague, storage) =>
  createIdentityLookup(storage, espnLeague.name, { readNativeVendor: async () => ESPN_VENDOR });

/**
 * A league's store over a stand-in for ESPN, its season loader as the store makes it but on the
 * test's clock, each restart a new store over the same storage.
 * @param {EspnLeague} espnLeague
 * @param {number} now
 * @param {{ months?: Record<string, any>, loadDetails?: (...args: any[]) => Promise<any> }} [options]
 *   `loadDetails` stands in for the watched game loader
 */
export function createLeagueStore(espnLeague, now, { months, loadDetails } = {}) {
  const { ctx, stored } = createDurableObjectContext();
  const espn = espnLeague.createFakeEspn({ months });
  const clock = { now };
  const createLoadSnapshot = (/** @type {typeof fetch} */ fetchImpl) =>
    espnLeague.createStoreLoader({
      fetchImpl,
      now: () => clock.now,
      storage: ctx.storage,
      readDoc: (key) => ctx.storage.get(key),
      identityLookup: createLeagueIdentities(espnLeague, ctx.storage),
    }).loadSnapshot;
  const restartStore = () =>
    new espnLeague.SeasonStore(
      ctx,
      {},
      { now: () => clock.now, fetchImpl: espn.fetchImpl, createLoadSnapshot, loadDetails },
    );
  return { store: restartStore(), restartStore, espn, clock, stored };
}

/**
 * The id of each game a saved season or schedule names, in the order it names them.
 * @param {any} document
 * @returns {string[]}
 */
export const listSavedGameIds = (document) => [
  ...(document.games ?? []).map((/** @type {any} */ game) => game.id),
  ...(document.nearestGames ?? []).map((/** @type {any} */ game) => game.id),
  ...(document.series ?? []).flatMap((/** @type {any} */ series) =>
    series.nextGame ? [series.nextGame.id] : [],
  ),
];
