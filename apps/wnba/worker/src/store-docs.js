// Where the store keeps each season's record, and each game's box score and lead.

/** @param {number} year */
export const nameSeasonKey = (year) => `seasons/${year}`;

export const GAME_DETAILS_COLLECTION = "games";
export const GAME_DETAIL_FIELDS = ["boxScore", "lead"];

/** @param {string} id */
export const nameGameDetailsKey = (id) => `${GAME_DETAILS_COLLECTION}/${id}`;
