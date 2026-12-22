// Corroborated matching of a vendor's records to the records the ledger already holds.
import { readPlayerName } from "./player-name.js";
import { readEasternDay } from "../page/days.js";

/** @param {any} game */
const readIdentityDay = (game) =>
  game.date ??
  (Number.isFinite(Date.parse(game.start)) ? readEasternDay(Date.parse(game.start)).date : null);

/** @param {any} record */
export const nameIdentityGameGroup = (record) =>
  JSON.stringify([record.away, record.home, readIdentityDay(record)]);

function hasSameTeams(first, second) {
  return !!first.away && !!first.home && first.away === second.away && first.home === second.home;
}

function matchesGame(first, second) {
  return (
    hasSameTeams(first, second) &&
    !!readIdentityDay(first) &&
    readIdentityDay(first) === readIdentityDay(second)
  );
}

function matchesPlayer(first, second) {
  const name = readPlayerName(first);
  if (!name || name !== readPlayerName(second)) return false;
  if (first.birthdate && second.birthdate) return first.birthdate === second.birthdate;
  return (
    !!first.team && first.team === second.team && !!first.number && first.number === second.number
  );
}

function findIdentityCandidate(type, record, uniqueNatives, uniqueRecords) {
  const matches = uniqueNatives.filter((native) =>
    type === "game" ? matchesGame(native, record) : matchesPlayer(native, record),
  );
  const numbered =
    type === "game" &&
    Number.isInteger(record.gameNumber) &&
    record.gameNumber > 0 &&
    matches.some((native) => Number.isInteger(native.gameNumber) && native.gameNumber > 0);
  const candidates = numbered
    ? matches.filter((native) => native.gameNumber === record.gameNumber)
    : matches;
  const candidate = candidates.length === 1 ? candidates[0] : null;
  const competitors =
    candidate &&
    uniqueRecords.filter((other) =>
      type === "game"
        ? matchesGame(candidate, other) && (!numbered || other.gameNumber === candidate.gameNumber)
        : matchesPlayer(candidate, other),
    );
  const confident =
    candidate && competitors.length === 1 && (type !== "game" || numbered || matches.length === 1);
  return { candidate, confident: !!confident, numbered };
}

/**
 * The one native record a vendor's record confidently matches, with how, or null when none or
 * more than one does, or another of the vendor's records matches it as well.
 * @param {"game" | "player"} type
 * @param {any} record the vendor's record
 * @param {any[]} natives
 * @param {any[]} records every record the vendor's batch holds
 */
export function findConfidentMatch(type, record, natives, records) {
  const { candidate, confident, numbered } = findIdentityCandidate(type, record, natives, records);
  return confident ? { candidate, numbered } : null;
}

/**
 * The evidence a match of a vendor's record keeps, by its method.
 * @param {"game" | "player"} type
 * @param {any} record
 * @param {string} method
 */
export const describeMatchEvidence = (type, record, method) => ({
  method,
  ...(type === "game"
    ? {
        away: record.away,
        home: record.home,
        day: readIdentityDay(record),
        gameNumber: record.gameNumber ?? null,
      }
    : {
        name: readPlayerName(record),
        team: record.team ?? null,
        number: record.number ?? null,
        birthdate: record.birthdate ?? null,
      }),
});

/**
 * How a confident match was made.
 * @param {"game" | "player"} type
 * @param {boolean} numbered
 */
export const nameMatchMethod = (type, numbered) =>
  type === "player" ? "player-facts" : numbered ? "game-number" : "teams-day";
