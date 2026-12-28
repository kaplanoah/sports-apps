import { testStreamedTabs } from "../../../../tests/browser/streamed-tabs.mjs";
import { test, expect, openApp, TONIGHT_GAME_ID } from "./harness.mjs";

testStreamedTabs(test, expect, { openApp, game: TONIGHT_GAME_ID });
