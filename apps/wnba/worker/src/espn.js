// Reading ESPN, the WNBA's source, which every route the Worker serves shares.
import {
  fetchEspnJson as fetchSharedEspnJson,
  nameEspnDayRequest,
  nameEspnSite,
} from "../../../../shared/worker/espn-adapter.js";
import { LIVE_CACHE_SECONDS } from "../../../../shared/worker/upstream.js";

export { formatEspnDay } from "../../../../shared/worker/espn-adapter.js";

export const ESPN_SPORT = "basketball/wnba";
export const ESPN_SITE = nameEspnSite(ESPN_SPORT);
export const ESPN_USER_AGENT = "wnba-page/1.0";
export const ESPN_HEADERS = { accept: "application/json", "user-agent": ESPN_USER_AGENT };

/** @param {string} day as YYYYMMDD */
export const ESPN_DAY_REQUEST = (day) => nameEspnDayRequest(ESPN_SPORT, day);

/**
 * Reads one of ESPN's feeds, letting Cloudflare's edge keep the answer for `cacheSeconds`, or not
 * at all when it's null.
 * @param {(input: string, init: object) => Promise<Response>} fetchImpl
 * @param {string} url
 * @param {number | null} cacheSeconds
 */
export const fetchEspnJson = (fetchImpl, url, cacheSeconds) =>
  fetchSharedEspnJson(fetchImpl, url, cacheSeconds, ESPN_HEADERS);

/**
 * ESPN's scoreboard of one day.
 * @param {(input: string, init: object) => Promise<Response>} fetchImpl
 * @param {string} day as YYYYMMDD
 */
export const fetchEspnDay = (fetchImpl, day) =>
  fetchEspnJson(fetchImpl, ESPN_DAY_REQUEST(day), LIVE_CACHE_SECONDS);
