// Names and document paths in the store's HTTP and socket protocol.

// Which season the league's updates are for, so pages never go by their own clocks.
export const CURRENT_SEASON_PATH = "live/current";

// When the store's last update finished, which every page hears.
export const STATUS_PATH = "live/status";

export const SEASONS_COLLECTION = "seasons";

/** @param {number} year */
export const nameSeasonPath = (year) => `${SEASONS_COLLECTION}/${year}`;

// Every game of a basketball season keeps a document of its own, which only the Games view reads,
// so the season's record that pages watch through every live game doesn't carry it.
/** @param {number} year */
export const nameSchedulePath = (year) => `schedules/${year}`;

const NAME_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

/** @param {unknown} name */
export const isStoreName = (name) => typeof name === "string" && NAME_PATTERN.test(name);

/** @param {unknown} path */
export function isStoreDocumentPath(path) {
  if (typeof path !== "string") return false;
  const [collection, id, ...rest] = path.split("/");
  return isStoreName(collection) && isStoreName(id) && !rest.length;
}
