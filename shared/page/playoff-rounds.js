// A basketball league's playoff rounds of best-of series, each series named by its round and its
// place in the round, as the page and the Worker both read them.

/** @typedef {Record<number, { name: string, shortName: string, bestOf: number }>} Rounds */

/** @param {number} round @param {number} series */
export const nameSeries = (round, series) => `${round}-${series}`;

/**
 * A league's rules for its rounds: the wins that take a series in each, and a series' round by its
 * id, or none for an id that names no series of its rounds.
 * @param {Rounds} rounds
 */
export const readPlayoffRules = (rounds) => ({
  /** @param {number} round */
  countWinsNeeded: (round) => Math.ceil(rounds[round].bestOf / 2),
  /**
   * @param {string} id
   * @returns {{ round?: number }}
   */
  readSeriesFacts(id) {
    const [round, series, extra] = id.split("-");
    return Object.hasOwn(rounds, round) && /^\d$/.test(series ?? "") && !extra
      ? { round: Number(round) }
      : {};
  },
});
