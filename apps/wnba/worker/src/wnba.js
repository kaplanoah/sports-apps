import { readEasternDay } from "#shared/days.js";
import { createSeasonParam } from "../../../../shared/worker/seasons.js";

export const SEASON_PARAM = createSeasonParam({
  firstSeason: 1997,
  readCalendarSeason: (now) => readEasternDay(now).year,
});
