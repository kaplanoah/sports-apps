// Which source each part of a stored document takes its value from, as fresh answers from several
// sources arrive. An eligible fresh answer ranks above the saved part, and among fresh answers the
// league's own ranks first, then ESPN's, then Balldontlie's. A part takes its whole value from one
// source, so it never mixes two answers. A part never goes back, like a final to a game under way,
// and a settled part, like a final's score, changes only by a source ranked at least as high as
// the one that gave it, so a source can correct itself and the league can correct a backup, but a
// backup can't overwrite the league's final word.
import { isSameJson } from "../page/compare.js";
import { ESPN_VENDOR } from "./espn-adapter.js";
import { isGuardFor } from "./identity.js";
import { readPartOrigin } from "./part-provenance.js";

/** @typedef {import("./identity.js").IdentityGuard} IdentityGuard */
/** @typedef {import("./part-provenance.js").DocumentProvenance} DocumentProvenance */

/**
 * One source's fresh answer for a document's parts. A source other than the league vouches for a
 * part only with the identity guards that tie it to the document's ids, an empty list for a part
 * that names nothing a vendor numbers, like a team's standing. Where the league's answer is
 * complete for a part, it lists every part of that kind the document has, so one it leaves out is
 * gone; a backup's never takes one away.
 * @typedef {object} SourceAnswer
 * @property {string} source
 * @property {Record<string, unknown>} parts
 * @property {Record<string, IdentityGuard[]>} [guards]
 * @property {(name: string) => boolean} [isCompleteFor] whether the answer lists every part of
 *   the named part's kind, like each of the season's games
 */

/**
 * A source's answer for a part that the store found its guards no longer hold for.
 * @typedef {{ name: string, source: string }} RefusedPart
 */

/**
 * What a league says of its parts.
 * @typedef {object} MergeRules
 * @property {string[]} order the sources, the league's own first
 * @property {(name: string, value: unknown) => number} readProgress how far along a part is, like
 *   a game before, during, and after it's played
 * @property {(name: string, value: unknown) => boolean} isSettled whether a part is final
 * @property {(name: string, value: unknown) => PartEntity[]} listPartEntities the games and players
 *   a part names, which a source other than the league vouches for with a guard each
 */

/**
 * @typedef {{ type: string, id: string }} PartEntity
 */

/**
 * @typedef {object} MergedParts
 * @property {Record<string, unknown>} parts
 * @property {Record<string, string | null>} sources the source of each part a fresh answer set
 *   or confirmed, unless one ranked higher gave it, and null for each part one took away
 * @property {Record<string, IdentityGuard[]>} guards the guards each part's source vouched with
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

/**
 * @typedef {object} Candidate
 * @property {number} rank
 * @property {string} source
 * @property {unknown} value
 * @property {unknown} comparable the value as the store would save it
 * @property {IdentityGuard[]} guards
 */

/**
 * @typedef {SourceAnswer & { comparable?: Record<string, unknown> }} RankedAnswer
 */

// A league whose own source is ESPN, with no feed of its own, ranks it once.
/** @param {string} native the league's own source */
export const listSourceOrder = (native) => [...new Set([native, ESPN_VENDOR, "balldontlie"])];

/**
 * @param {RankedAnswer[]} answers
 * @param {string[]} order
 */
const sortByRank = (answers, order) =>
  answers
    .filter((answer) => order.includes(answer.source))
    .sort((first, second) => order.indexOf(first.source) - order.indexOf(second.source));

// A part whose origin is missing, or names a value the part no longer holds, counts as the
// league's own.
/**
 * The rank of the source a saved part came from, and when it took its value, if known.
 * @param {DocumentProvenance | null} provenance
 * @param {string} name
 * @param {unknown} saved
 * @param {MergeRules} rules
 * @returns {Promise<{ rank: number, at: string | null }>}
 */
async function readSavedOrigin(provenance, name, saved, rules) {
  if (saved === undefined) return { rank: rules.order.length, at: null };
  const origin = await readPartOrigin(provenance, name, saved);
  if (!origin) return { rank: 0, at: null };
  const rank = rules.order.indexOf(origin.source);
  return { rank: rank === -1 ? rules.order.length : rank, at: origin.at };
}

// Merges run in the order they were queued, not the order their reads finished, so an answer read
// before the saved part took its value would put back what a later read replaced.
/**
 * @param {string} at when the answers were read
 * @param {string | null} originAt when the saved part took its value
 */
const isReadBefore = (at, originAt) => originAt !== null && Date.parse(at) < Date.parse(originAt);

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
 * Whether guards of a source's own associations name exactly the entities a part names, each of
 * them and none else.
 * @param {IdentityGuard[]} guards
 * @param {PartEntity[]} entities
 * @param {string} source
 */
const isGuardingEach = (guards, entities, source) =>
  guards.every((guard) => entities.some((entity) => isGuardFor(guard, entity, source))) &&
  entities.every((entity) => guards.some((guard) => isGuardFor(guard, entity, source)));

/**
 * @param {SourceAnswer} answer
 * @param {string} name
 * @param {MergeRules} rules
 */
function isVouchedFor(answer, name, rules) {
  if (answer.source === rules.order[0]) return true;
  const guards = answer.guards?.[name];
  return (
    Array.isArray(guards) &&
    isGuardingEach(guards, rules.listPartEntities(name, answer.parts[name]), answer.source)
  );
}

/**
 * @param {unknown} value
 * @param {unknown} saved
 * @param {string} name
 * @param {MergeRules} rules
 */
const isGoingBack = (value, saved, name, rules) =>
  saved !== undefined && rules.readProgress(name, value) < rules.readProgress(name, saved);

/**
 * @param {RefusedPart[]} refused
 * @param {string} name
 * @param {string} source
 */
const isRefused = (refused, name, source) =>
  refused.some((part) => part.name === name && part.source === source);

/**
 * The best fresh word on a part that may change it: the highest-ranked answer that has it, or,
 * from the league's complete answer, that it is gone.
 * @param {RankedAnswer[]} answers in rank order
 * @param {string} name
 * @param {unknown} saved
 * @param {number} neededRank
 * @param {MergeRules} rules
 * @param {RefusedPart[]} refused
 * @returns {Candidate | null}
 */
function findBestCandidate(answers, name, saved, neededRank, rules, refused) {
  const [native] = rules.order;
  for (const answer of answers) {
    const rank = rules.order.indexOf(answer.source);
    const value = answer.parts[name];
    if (rank > neededRank) break;
    if (value === undefined) {
      if (answer.source === native && answer.isCompleteFor?.(name))
        return { rank, source: answer.source, value, comparable: value, guards: [] };
      continue;
    }
    if (
      !isVouchedFor(answer, name, rules) ||
      isRefused(refused, name, answer.source) ||
      isGoingBack(value, saved, name, rules)
    )
      continue;
    const comparable = answer.comparable ? answer.comparable[name] : value;
    return { rank, source: answer.source, value, comparable, guards: answer.guards?.[name] ?? [] };
  }
  return null;
}

/**
 * Each part of a document from the saved parts and the sources' fresh answers. A part keeps the
 * fresh value even where it saves as the saved one, so the store prepares what the source said.
 * @param {object} merge
 * @param {Record<string, unknown>} merge.saved the document's parts as saved
 * @param {DocumentProvenance | null} merge.provenance
 * @param {RankedAnswer[]} merge.answers
 * @param {string} merge.at when the answers were read
 * @param {MergeRules} merge.rules
 * @param {RefusedPart[]} [merge.refused]
 * @returns {Promise<MergedParts>}
 */
export async function mergeSourceParts({ saved, provenance, answers, at, rules, refused = [] }) {
  const ranked = sortByRank(answers, rules.order);
  const names = new Set([
    ...Object.keys(saved),
    ...ranked.flatMap((answer) => Object.keys(answer.parts)),
  ]);
  /** @type {Record<string, unknown>} */
  const parts = {};
  /** @type {Record<string, string | null>} */
  const sources = {};
  /** @type {Record<string, IdentityGuard[]>} */
  const guards = {};
  for (const name of [...names].sort()) {
    const origin = await readSavedOrigin(provenance, name, saved[name], rules);
    const neededRank = readNeededRank(saved[name], name, origin.rank, rules);
    const best = isReadBefore(at, origin.at)
      ? null
      : findBestCandidate(ranked, name, saved[name], neededRank, rules, refused);
    if (!best) {
      if (saved[name] !== undefined) parts[name] = saved[name];
      continue;
    }
    const isUnchanged = isSameJson(best.comparable, saved[name]);
    if (best.value === undefined) {
      if (!isUnchanged) sources[name] = null;
      continue;
    }
    parts[name] = best.value;
    if (isUnchanged && best.rank > origin.rank) continue;
    sources[name] = best.source;
    if (best.guards.length) guards[name] = best.guards;
  }
  return { parts, sources, guards };
}

/**
 * The parts of each answer as the store would save them, for comparing with the saved parts.
 * @param {DocumentMerge} merge
 * @param {any} saved
 * @param {(document: any) => any} prepare
 * @returns {RankedAnswer[]}
 */
const readComparableAnswers = (merge, saved, prepare) =>
  merge.answers.map((answer) => ({
    ...answer,
    comparable: merge.readParts(
      prepare(merge.writeParts(saved, { ...merge.readParts(saved), ...answer.parts })),
    ),
  }));

/**
 * The document a merge saves, with the source of each part a fresh answer set, and no document
 * where none is saved and no source answered, so a merge never makes one up.
 * @param {DocumentMerge} merge
 * @param {any} saved the document as saved, or null
 * @param {DocumentProvenance | null} provenance
 * @param {object} [options]
 * @param {RefusedPart[]} [options.refused]
 * @param {((document: any) => any) | null} [options.prepare] a document as the store would save
 *   it, without storage, when the store adds to what it saves
 */
export async function mergeDocument(
  merge,
  saved,
  provenance,
  { refused = [], prepare = null } = {},
) {
  const merged = await mergeSourceParts({
    saved: merge.readParts(saved),
    provenance,
    answers: prepare ? readComparableAnswers(merge, saved, prepare) : merge.answers,
    at: merge.at,
    rules: merge.rules,
    refused,
  });
  const isEmpty = saved === null && !Object.keys(merged.parts).length;
  return {
    document: isEmpty ? null : merge.writeParts(saved, merged.parts),
    sources: merged.sources,
    guards: merged.guards,
  };
}
