import { openSettings } from "../../../../tests/browser/settings.mjs";
import { testNotifiedGameIds } from "../../../../tests/browser/notified-game-ids.mjs";
import { test, expect, openApp } from "./harness.mjs";
import { ONE_PAST_SEASON } from "./past-season.mjs";

testNotifiedGameIds(test, expect, {
  openApp,
  openSettings,
  openAppWithPastSeason: (page) => openApp(page, ONE_PAST_SEASON),
});
