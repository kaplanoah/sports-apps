import { openSettings } from "../../../../tests/browser/settings.mjs";
import { testNotifiedGameIds } from "../../../../tests/browser/notified-game-ids.mjs";
import { test, expect, openApp } from "./harness.mjs";

testNotifiedGameIds(test, expect, { openApp, openSettings });
