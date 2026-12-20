export const OPAQUE_GAMES = [
  {
    id: "g_7c3e9b2a4f18",
    leagueId: "league-game-six",
    espnId: "espn-game-six",
    facts: {
      season: 2026,
      isCupFinal: false,
      round: 3,
      series: "3-2",
      number: 6,
      away: "ATL",
      home: "GSV",
      start: "2026-10-29T00:00:00Z",
    },
  },
  {
    id: "g_2b8d6e0f9a31",
    leagueId: "league-game-seven",
    espnId: "espn-game-seven",
    facts: {
      season: 2026,
      isCupFinal: false,
      round: 3,
      series: "3-3",
      number: 7,
      away: "ATL",
      home: "GSV",
      start: "2026-11-01T00:00:00Z",
    },
  },
];

export const OPAQUE_PLAYER = {
  id: "p_9e4a1c7b3d50",
  leagueId: "league-player-one",
  espnId: "espn-player-one",
  facts: { season: 2026, team: "ATL", firstName: "Fixture", lastName: "Player" },
};

/**
 * Each record's associations, by ESPN's ID the league names it by and by its former vendor's.
 * @param {string} type @param {{ id: string, leagueId: string, espnId: string, facts: object }} record
 */
const describeRecordObservations = (type, record) =>
  [
    { vendor: "espn", vendorId: record.espnId },
    { vendor: "wnba", vendorId: record.leagueId },
  ].map((association) => ({
    type,
    internalId: record.id,
    ...association,
    facts: record.facts,
    evidence: { method: "existing-id" },
  }));

export const describeLedgerObservations = () => [
  ...OPAQUE_GAMES.flatMap((game) => describeRecordObservations("game", game)),
  ...describeRecordObservations("player", OPAQUE_PLAYER),
];

export const describeEspnIdentities = () =>
  OPAQUE_GAMES.map((game) => ({ id: game.espnId, ...game.facts }));
