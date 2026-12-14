// League adapters supply eligibility and names from the snapshot also saved for the page.
/**
 * @param {any[] | null} games
 * @param {number} season
 * @param {(game: any) => { away: string, home: string }} readTeams
 * @returns {{ id: string, season: number, start: number, away: string, home: string, networks: string[], identityGuards?: unknown }[] | null}
 */
export function listTimedReminderGames(games, season, readTeams) {
  if (!games) return null;
  return games
    .map((game) => ({
      id: game.id,
      season,
      start: Date.parse(game.start),
      ...readTeams(game),
      networks: game.networks ?? [],
      // An invalid guard is kept too, so the store's claim refuses the game rather than
      // reading a guarded source as an unguarded one.
      ...(game.identityGuards !== undefined && { identityGuards: game.identityGuards }),
    }))
    .filter((game) => game.away && game.home && Number.isFinite(game.start));
}
