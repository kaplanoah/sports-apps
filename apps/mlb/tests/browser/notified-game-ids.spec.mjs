import { testNotifiedGameIds } from "../../../../tests/browser/notified-game-ids.mjs";
import { test, expect, openApp, openSettings } from "./harness.mjs";

testNotifiedGameIds(test, expect, { openApp, openSettings });
