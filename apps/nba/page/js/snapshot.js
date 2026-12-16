// The app-owned season format and playoff rules, shared with the Worker without DOM or globals.

// Raise the version when a page can no longer read the season record's shape.
export const SNAPSHOT_VERSION = 1;

export const ROUNDS = {
  1: { name: "First Round", shortName: "1st Rd", bestOf: 7 },
  2: { name: "Conference Semifinals", shortName: "Conf Semis", bestOf: 7 },
  3: { name: "Conference Finals", shortName: "Conf Finals", bestOf: 7 },
  4: { name: "NBA Finals", shortName: "Finals", bestOf: 7 },
};
/** @param {number} round */
export const countWinsNeeded = (round) => Math.ceil(ROUNDS[round].bestOf / 2);

/** @param {number} round @param {number} series */
export const nameSeries = (round, series) => `${round}-${series}`;
