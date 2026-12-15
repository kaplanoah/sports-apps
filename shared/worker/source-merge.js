// Which source each part of a stored document takes its value from, as fresh answers from several
// sources arrive. An eligible fresh answer ranks above the saved part, and among fresh answers the
// league's own ranks first, then ESPN's, then Balldontlie's. A part takes its whole value from one
// source, so it never mixes two answers. A part never goes back, like a final to a game under way,
// and a settled part, like a final's score, changes only by a source ranked at least as high as
// the one that gave it, so a source can correct itself and the league can correct a backup, but a
// backup can't overwrite the league's final word.
import { isSameJson } from "../page/compare.js";
import { readPartOrigin } from "./part-provenance.js";

/** @typedef {import("./identity.js").IdentityGuard} IdentityGuard */
/** @typedef {import("./part-provenance.js").DocumentProvenance} DocumentProvenance */

/**
 * One source's fresh answer for a document's parts. A source other than the league vouches for a
 * part only with the identity guards that tie it to the document's ids, an empty list for a part
 * that names nothing a vendor numbers, like a team's standing. A complete answer lists every part
 * the document has, so a part it leaves out is gone.
 * @typedef {object} SourceAnswer
 * @property {string} source
 * @property {Record<string, unknown>} parts
 * @property {Record<string, IdentityGuard[]>} [guards]
 * @property {boolean} [isComplete]
 */

/**
 * What a league says of its parts.
 * @typedef {object} MergeRules
 * @property {string[]} order the sources, the league's own first
 * @property {(name: string, value: unknown) => number} readProgress how far along a part is, like
 *   a game before, during, and after it's played
 * @property {(name: string, value: unknown) => boolean} isSettled whether a part is final
 */

/**
 * @typedef {object} MergedParts
 * @property {Record<string, unknown>} parts
 * @property {Record<string, string | null>} sources the source of each part a fresh answer set
 *   or confirmed, unless one ranked higher gave it, and null for each part one took away
 * @property {IdentityGuard[]} identityGuards
 */

/**
 * A merge of a document's fresh answers onto the document as saved.
 * @typedef {object} DocumentMerge
 * @property {string} at when the answers were read
 * @property {SourceAnswer[]} answers
 * @property {MergeRules} rules
 * @property {(document: any) => Record<string, unknown>} readParts a document's parts, and none
 *   for null
 * @property {(document: any, parts: Record<string, unknown>) => object} writeParts the document,
 *   or a new one for null, holding these parts in place of its own
 */

/** @typedef {{ rank: number, source: string, value: unknown, guards: IdentityGuard[] }} Candidate */

/** @param {string} native the league's own source */
export const listSourceOrder = (native) => [native, "espn", "balldontlie"];

/**
 * @param {SourceAnswer[]} answers
 * @param {string[]} order
 */
const sortByRank = (answers, order) =>
  answers
    .filter((answer) => order.includes(answer.source))
    .sort((first, second) => order.indexOf(first.source) - order.indexOf(second.source));

// A part saved before provenance, or changed since without naming its source, came from the
// league's own feeds.
/**
 * The rank of the source a saved part came from.
 * @param {DocumentProvenance | null} provenance
 * @param {string} name
 * @param {unknown} saved
 * @param {MergeRules} rules
 */
async function readOriginRank(provenance, name, saved, rules) {
  if (saved === undefined) return rules.order.length;
  const origin = await readPartOrigin(provenance, name, saved);
  if (!origin) return 0;
  const rank = rules.order.indexOf(origin.source);
  return rank === -1 ? rules.order.length : rank;
}

/**
 * The rank a source needs to change a saved part: any while the part isn't settled, and once it
 * is, that of the source it came from or higher.
 * @param {unknown} saved
 * @param {string} name
 * @param {number} originRank
 * @param {MergeRules} rules
 */
const readNeededRank = (saved, name, originRank, rules) =>
  saved !== undefined && rules.isSettled(name, saved) ? originRank : Infinity;

/**
 * @param {SourceAnswer} answer
 * @param {string} name
 * @param {string} native
 */
const isVouchedFor = (answer, name, native) =>
  answer.source === native || Array.isArray(answer.guards?.[name]);

/**
 * @param {unknown} value
 * @param {unknown} saved
 * @param {string} name
 * @param {MergeRules} rules
 */
const isGoingBack = (value, saved, name, rules) =>
  saved !== undefined && rules.readProgress(name, value) < rules.readProgress(name, saved);

/**
 * The best fresh word on a part that may change it: the highest-ranked answer that has it, or,
 * from a complete answer, that it is gone.
 * @param {SourceAnswer[]} answers in rank order
 * @param {string} name
 * @param {unknown} saved
 * @param {number} neededRank
 * @param {MergeRules} rules
 * @returns {Candidate | null}
 */
function findBestCandidate(answers, name, saved, neededRank, rules) {
  const [native] = rules.order;
  for (const answer of answers) {
    const rank = rules.order.indexOf(answer.source);
    const value = answer.parts[name];
    if (rank > neededRank) break;
    if (value === undefined) {
      if (answer.isComplete) return { rank, source: answer.source, value, guards: [] };
      continue;
    }
    if (!isVouchedFor(answer, name, native) || isGoingBack(value, saved, name, rules)) continue;
    return { rank, source: answer.source, value, guards: answer.guards?.[name] ?? [] };
  }
  return null;
}

/** @param {IdentityGuard[]} guards */
const listDistinctGuards = (guards) =>
  guards.filter((guard, index) => guards.findIndex((other) => isSameJson(other, guard)) === index);

/**
 * Each part of a document from the saved parts and the sources' fresh answers.
 * @param {object} merge
 * @param {Record<string, unknown>} merge.saved the document's parts as saved
 * @param {DocumentProvenance | null} merge.provenance
 * @param {SourceAnswer[]} merge.answers
 * @param {MergeRules} merge.rules
 * @returns {Promise<MergedParts>}
 */
export async function mergeSourceParts({ saved, provenance, answers, rules }) {
  const ranked = sortByRank(answers, rules.order);
  const names = new Set([
    ...Object.keys(saved),
    ...ranked.flatMap((answer) => Object.keys(answer.parts)),
  ]);
  /** @type {Record<string, unknown>} */
  const parts = {};
  /** @type {Record<string, string | null>} */
  const sources = {};
  /** @type {IdentityGuard[]} */
  const guards = [];
  for (const name of [...names].sort()) {
    const originRank = await readOriginRank(provenance, name, saved[name], rules);
    const neededRank = readNeededRank(saved[name], name, originRank, rules);
    const best = findBestCandidate(ranked, name, saved[name], neededRank, rules);
    if (!best || isSameJson(best.value, saved[name])) {
      if (saved[name] === undefined) continue;
      parts[name] = saved[name];
      if (best && best.rank <= originRank) sources[name] = best.source;
    } else if (best.value === undefined) {
      sources[name] = null;
    } else {
      parts[name] = best.value;
      sources[name] = best.source;
      guards.push(...best.guards);
    }
  }
  return { parts, sources, identityGuards: listDistinctGuards(guards) };
}

/**
 * The document a merge saves, with the source of each part a fresh answer set, and no document
 * where none is saved and no source answered, so a merge never makes one up.
 * @param {DocumentMerge} merge
 * @param {any} saved the document as saved, or null
 * @param {DocumentProvenance | null} provenance
 */
export async function mergeDocument(merge, saved, provenance) {
  const merged = await mergeSourceParts({
    saved: merge.readParts(saved),
    provenance,
    answers: merge.answers,
    rules: merge.rules,
  });
  const isEmpty = saved === null && !Object.keys(merged.parts).length;
  return {
    document: isEmpty ? null : merge.writeParts(saved, merged.parts),
    sources: merged.sources,
    identityGuards: merged.identityGuards,
  };
}
