// Finding a team's code in a league's table of teams by an id a source names it by, like ESPN's.

/**
 * @param {Record<string, Record<string, unknown>>} teams a league's teams by code
 * @param {string} idField the field that holds each team's id, like `espnId`
 * @returns {(id: string | number) => string | null}
 */
export function createTeamFinder(teams, idField) {
  const codeById = new Map(Object.entries(teams).map(([code, team]) => [team[idField], code]));
  return (id) => codeById.get(Number(id)) ?? null;
}
