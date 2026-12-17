import { isRecordId } from "../page/store-path.js";
import { mergeReadDetails } from "./detail-merge.js";
import { createReusedLoader } from "./upstream.js";
import { respondError, respondJson } from "./responses.js";

export const DETAIL_REUSE_MS = 5000;
export const DETAIL_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
export const MAX_DETAIL_ANSWERS = 100;
export const DETAIL_READS_JOB = "details";
export const DETAIL_ANSWER_PREFIX = "detail-answer:";

/**
 * @typedef {object} DetailRead
 * @property {string[]} parameters the parameters this service reads
 * @property {(services: any, url: URL) => Promise<Response>} read
 * @property {(url: URL) => string} [nameKey] the canonical document path
 * @property {string} [field] the answer's field inside its canonical document
 * @property {Record<string, "game" | "player">} [ids] the parameters naming a record, by its type
 */

/**
 * Store-owned reads share work, prefer canonical documents on failures, and retain a bounded
 * cache for answers that have no canonical document.
 * @param {Record<string, DetailRead>} reads
 * @param {{ storage: import("./season-store.js").JobContext["storage"], now: () => number, docs: import("./season-store.js").SeasonDocuments, services: any, recordIds: import("./identity.js").RecordIds }} context
 */
export function createDetailReads(reads, { storage, now, docs, services, recordIds }) {
  let saving = Promise.resolve();

  async function keepAnswer(key, body) {
    saving = saving
      .catch(() => {})
      .then(async () => {
        const entries = await storage.list(DETAIL_ANSWER_PREFIX);
        entries.delete(DETAIL_ANSWER_PREFIX + key);
        const retained = [...entries].filter(([, value]) => now() - value.at < DETAIL_RETENTION_MS);
        retained.sort(([, first], [, second]) => second.at - first.at);
        const keep = new Set(retained.slice(0, MAX_DETAIL_ANSWERS - 1).map(([entry]) => entry));
        for (const entry of entries.keys()) if (!keep.has(entry)) await storage.delete(entry);
        await storage.put(DETAIL_ANSWER_PREFIX + key, { at: now(), body });
      });
    await saving;
    return (await storage.get(DETAIL_ANSWER_PREFIX + key))?.body ?? body;
  }

  const load = createReusedLoader(
    async (key) => {
      const url = new URL(key, "https://store");
      const service = reads[url.pathname];
      const canonicalKey = service.nameKey?.(url);
      const before = canonicalKey ? await docs.read(canonicalKey) : null;
      const response = await service.read(services, url);
      if (!response.ok) throw response;
      let body = await response.json();
      if (canonicalKey) {
        await docs.update(canonicalKey, (latest) =>
          service.field
            ? mergeReadDetails(before, { [service.field]: body }, latest, [service.field])
            : mergeReadDetails(before, body, latest),
        );
        const saved = await docs.read(canonicalKey);
        body = (service.field ? saved?.[service.field] : saved) ?? body;
      } else body = await keepAnswer(url.pathname + url.search, body);
      return body;
    },
    DETAIL_REUSE_MS,
    now,
  );

  /** @param {URL} asked */
  return async function readDetail(asked) {
    const service = reads[asked.pathname];
    if (!service) return null;
    const url = new URL(asked.pathname, "https://store");
    for (const parameter of service.parameters) {
      const value = asked.searchParams.get(parameter);
      if (value === null) continue;
      const type = service.ids?.[parameter];
      const isResolved = type !== undefined && isRecordId(type, value);
      url.searchParams.set(parameter, isResolved ? await recordIds.resolve(type, value) : value);
    }
    url.searchParams.sort();
    const key = url.pathname + url.search;
    try {
      return respondJson(await load(key));
    } catch (error) {
      if (error instanceof Response && error.status < 500 && ![404, 409].includes(error.status))
        return error.clone();
      if (service.nameKey) {
        const stored = await docs.read(service.nameKey(url));
        const kept = service.field ? stored?.[service.field] : stored;
        if (kept) return respondJson(kept);
      } else {
        const cached = await storage.get(DETAIL_ANSWER_PREFIX + key);
        if (cached && now() - cached.at < DETAIL_RETENTION_MS) return respondJson(cached.body);
        if (cached) await storage.delete(DETAIL_ANSWER_PREFIX + key);
      }
      return error instanceof Response
        ? error.clone()
        : respondError(502, "upstream_error", "Couldn't read the stored details. Try again.");
    }
  };
}

/**
 * @param {Record<string, unknown>} reads
 * @param {(request: Request, env: any, path: string) => Promise<Response>} forwardToStore
 */
export const createDetailForwards = (reads, forwardToStore) =>
  Object.fromEntries(
    Object.keys(reads).map((path) => [
      path,
      (url, env) => forwardToStore(new Request(url), env, path),
    ]),
  );
