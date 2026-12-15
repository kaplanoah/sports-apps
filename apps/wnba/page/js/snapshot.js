// The app-owned season format and playoff rules, shared with the Worker without DOM or globals.

// Raise the version when a page can no longer read the season record's shape.
export const SNAPSHOT_VERSION = 1;

// Every game of a season keeps a document of its own, which only the Games view reads, so the
// season's record that pages watch through every live game doesn't carry it.
/** @param {number} year */
export const nameScheduleKey = (year) => `schedules/${year}`;

export const ROUNDS = {
  1: { name: "First Round", shortName: "1st Rd", bestOf: 3 },
  2: { name: "Semifinals", shortName: "Semis", bestOf: 5 },
  3: { name: "WNBA Finals", shortName: "Finals", bestOf: 7 },
};
/** @param {number} round */
export const countWinsNeeded = (round) => Math.ceil(ROUNDS[round].bestOf / 2);

export const nameSeries = (round, series) => `${round}-${series}`;

/** @param {string} id */
export function readSeriesFacts(id) {
  const [round, series, extra] = id.split("-");
  return Object.hasOwn(ROUNDS, round) && /^\d$/.test(series ?? "") && !extra
    ? { round: Number(round) }
    : {};
}
