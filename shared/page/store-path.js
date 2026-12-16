// Names and document paths in the store's HTTP and socket protocol.

// Which season the league's updates are for, so pages never go by their own clocks.
export const CURRENT_SEASON_PATH = "live/current";

// When the store's last update finished, which every page hears.
export const STATUS_PATH = "live/status";

export const SEASONS_COLLECTION = "seasons";

/** @param {number} year */
export const nameSeasonPath = (year) => `${SEASONS_COLLECTION}/${year}`;

// A basketball season's games are kept in one document apart from its record, so the record that
// pages follow through every live game doesn't carry them.
/** @param {number} year */
export const nameSchedulePath = (year) => `schedules/${year}`;

const NAME_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

/** @param {unknown} name */
export const isStoreName = (name) => typeof name === "string" && NAME_PATTERN.test(name);

// A record's ID is a vendor's number for it or the one the identity ledger mints, so no record can
// share a name with the store's own documents beside it, like `games/status`.
export const VENDOR_ID = /^\d{1,12}$/;
const MINTED_DIGITS = 12;
const MINTED_PREFIXES = { game: "g", player: "p" };

/**
 * A new minted ID, from random hexadecimal digits.
 * @param {"game" | "player"} type @param {string} digits
 */
export const nameMintedId = (type, digits) =>
  `${MINTED_PREFIXES[type]}_${digits.slice(0, MINTED_DIGITS)}`;

/** @param {"game" | "player"} type @param {unknown} id */
export const isMintedId = (type, id) =>
  typeof id === "string" &&
  new RegExp(`^${MINTED_PREFIXES[type]}_[0-9a-f]{${MINTED_DIGITS}}$`).test(id);

/** @param {"game" | "player"} type @param {unknown} id */
export const isRecordId = (type, id) =>
  (typeof id === "string" && VENDOR_ID.test(id)) || isMintedId(type, id);

/**
 * @param {unknown} type
 * @returns {type is "game" | "player"}
 */
export const isRecordType = (type) =>
  typeof type === "string" && Object.hasOwn(MINTED_PREFIXES, type);

// Where a page asks for the ID the store keeps a record under, by the league's ID or its minted ID,
// like an old notification's.
export const RECORD_ID_PATH = "record-id";

/** @param {unknown} path */
export function isStoreDocumentPath(path) {
  if (typeof path !== "string") return false;
  const [collection, id, ...rest] = path.split("/");
  return isStoreName(collection) && isStoreName(id) && !rest.length;
}
