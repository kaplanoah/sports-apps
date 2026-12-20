import { LEAGUE_RECORD_IDS } from "../../../../shared/worker/identity.js";
import { createBoxScoreReader } from "../../worker/src/adapters/box-score.js";
import { ESPN_BOX_SCORES, readLiveSummary } from "../espn-box-score-fixtures.js";

export const ACES_AT_FEVER = "Game details: Aces at Fever, First Round Game 2";
export const FEVER_AT_ACES = "Game details: Fever at Aces, First Round Game 3";
export const VALKYRIES_AT_WINGS = "Game details: Valkyries at Wings, First Round Game 2";

/**
 * Valkyries at Wings, Game 2, under way in the third quarter, as the store's season has it.
 * @param {any} season
 */
export function startValkyriesAtWings(season) {
  const game = season.games.find((each) => each.id === "1042600112");
  Object.assign(game, { state: "live", status: "Q3 4:32", period: 3, clock: "4:32" });
  Object.assign(game.away, { score: 74 });
  Object.assign(game.home, { score: 72 });
  return season;
}

/**
 * ESPN's summary of Valkyries at Wings, Game 2, as it would read in the third quarter, with the
 * Wings in the bonus.
 */
export const liveSummary = readLiveSummary("1042600112");
const liveCompetition = liveSummary.header.competitions[0];
liveCompetition.timeoutsAvailable = true;
for (const competitor of liveCompetition.competitors) {
  competitor.linescores = competitor.linescores.slice(0, 3);
  competitor.fouls = { bonusState: competitor.homeAway === "home" ? "DOUBLE" : "NONE" };
}

/** The box score the Worker makes from ESPN's summary of Valkyries at Wings in the third quarter. */
export const readLiveBoxScore = () =>
  createBoxScoreReader({ recordIds: LEAGUE_RECORD_IDS })(
    {
      id: "1042600112",
      ...ESPN_BOX_SCORES.games["1042600112"].game,
      facts: { season: 2026, isCupFinal: false, round: 1 },
    },
    async () => liveSummary,
  );

/**
 * Valkyries at Wings, Game 2, over: the Wings won 108-100 in overtime.
 * @param {any} season
 */
export function finishValkyriesAtWings(season) {
  const game = season.games.find((each) => each.id === "1042600112");
  Object.assign(game, { state: "final", status: "Final/OT" });
  Object.assign(game.away, { score: 100 });
  Object.assign(game.home, { score: 108 });
  return season;
}

/** @param {import("@playwright/test").Page} page */
export function countBoxScoreReads(page) {
  const reads = { count: 0 };
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/box-score") reads.count += 1;
  });
  return reads;
}
