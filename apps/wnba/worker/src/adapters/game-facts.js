// Explicit WNBA ingestion facts decoded from the league's legacy game identifier.

// Legacy vendor IDs put a competition prefix before the season's last two digits and game suffix.
export const GAME_PREFIXES = {
  preseason: "101",
  regularSeason: "102",
  allStar: "103",
  playoffs: "104",
  cupFinal: "105",
};

const GAME_ID = new RegExp(`^(${Object.values(GAME_PREFIXES).join("|")})(\\d{2})\\d{5}$`);

/** @param {string} id */
export function readGameFacts(id) {
  const match = GAME_ID.exec(String(id));
  if (!match) return {};
  return {
    season: 2000 + Number(match[2]),
    isCupFinal: match[1] === GAME_PREFIXES.cupFinal,
  };
}
