import { openSettings } from "../../../../tests/browser/settings.mjs";
import { testGameReminderSettings } from "../../../../tests/browser/game-reminders.mjs";
import { test, expect, openApp, openLockedApp, TONIGHT_GAME_ID } from "./harness.mjs";

testGameReminderSettings(test, expect, {
  openApp,
  openSettings,
  openLockedApp,
  timing: "Time before tipoff",
  timingSize: 13.75,
  game: TONIGHT_GAME_ID,
  updates: "Final scores",
});
