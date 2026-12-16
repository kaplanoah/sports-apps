// Keyed by the league's own three-letter codes. `id` is the league's team ID, and `espnId` is
// ESPN's, which its scoreboards and standings name teams by.
const TEAMS = {
  ATL: { id: 1610612737, espnId: 1, city: "Atlanta", name: "Hawks" },
  BOS: { id: 1610612738, espnId: 2, city: "Boston", name: "Celtics" },
  BKN: { id: 1610612751, espnId: 17, city: "Brooklyn", name: "Nets" },
  CHA: { id: 1610612766, espnId: 30, city: "Charlotte", name: "Hornets" },
  CHI: { id: 1610612741, espnId: 4, city: "Chicago", name: "Bulls" },
  CLE: { id: 1610612739, espnId: 5, city: "Cleveland", name: "Cavaliers" },
  DAL: { id: 1610612742, espnId: 6, city: "Dallas", name: "Mavericks" },
  DEN: { id: 1610612743, espnId: 7, city: "Denver", name: "Nuggets" },
  DET: { id: 1610612765, espnId: 8, city: "Detroit", name: "Pistons" },
  GSW: { id: 1610612744, espnId: 9, city: "Golden State", name: "Warriors" },
  HOU: { id: 1610612745, espnId: 10, city: "Houston", name: "Rockets" },
  IND: { id: 1610612754, espnId: 11, city: "Indiana", name: "Pacers" },
  LAC: { id: 1610612746, espnId: 12, city: "LA", name: "Clippers" },
  LAL: { id: 1610612747, espnId: 13, city: "Los Angeles", name: "Lakers" },
  MEM: { id: 1610612763, espnId: 29, city: "Memphis", name: "Grizzlies" },
  MIA: { id: 1610612748, espnId: 14, city: "Miami", name: "Heat" },
  MIL: { id: 1610612749, espnId: 15, city: "Milwaukee", name: "Bucks" },
  MIN: { id: 1610612750, espnId: 16, city: "Minnesota", name: "Timberwolves" },
  NOP: { id: 1610612740, espnId: 3, city: "New Orleans", name: "Pelicans" },
  NYK: { id: 1610612752, espnId: 18, city: "New York", name: "Knicks" },
  OKC: { id: 1610612760, espnId: 25, city: "Oklahoma City", name: "Thunder" },
  ORL: { id: 1610612753, espnId: 19, city: "Orlando", name: "Magic" },
  PHI: { id: 1610612755, espnId: 20, city: "Philadelphia", name: "76ers" },
  PHX: { id: 1610612756, espnId: 21, city: "Phoenix", name: "Suns" },
  POR: { id: 1610612757, espnId: 22, city: "Portland", name: "Trail Blazers" },
  SAC: { id: 1610612758, espnId: 23, city: "Sacramento", name: "Kings" },
  SAS: { id: 1610612759, espnId: 24, city: "San Antonio", name: "Spurs" },
  TOR: { id: 1610612761, espnId: 28, city: "Toronto", name: "Raptors" },
  UTA: { id: 1610612762, espnId: 26, city: "Utah", name: "Jazz" },
  WAS: { id: 1610612764, espnId: 27, city: "Washington", name: "Wizards" },
};

const CODE_BY_ESPN_ID = new Map(Object.entries(TEAMS).map(([code, team]) => [team.espnId, code]));

/** @param {string | number} espnId */
export const findTeamCodeByEspnId = (espnId) => CODE_BY_ESPN_ID.get(Number(espnId)) ?? null;
