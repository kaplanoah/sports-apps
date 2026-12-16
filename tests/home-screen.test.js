import test from "node:test";
import assert from "node:assert/strict";
import { createContext, runInContext } from "node:vm";
import { readRepoFile } from "./repo-files.js";
import { ANDROID_AGENT, IPAD_AGENT, IPHONE, OLDER_IPHONE } from "./browser/devices.mjs";

/** @param {string} path from the repo's root @param {RegExp} pattern */
const readNamed = (path, pattern) => readRepoFile(path).match(pattern)?.[1];

// The tests' harness closes the welcome as the viewer would, under the key the page's plain
// scripts keep it closed by.
test("the tests close the welcome under the key the page keeps it closed by", () => {
  const drawn = readNamed("shared/page/pick-theme.js", /const WELCOME_CLOSED_KEY = "([^"]+)";/);
  assert.ok(drawn);
  assert.equal(
    readNamed("tests/browser/harness.mjs", /localStorage\.setItem\("([^"]+)", "closed"\)/),
    drawn,
  );
});

// The plain scripts that draw the welcome before the first paint can't import a module, so they
// make device.js's tests of the device themselves.
test("the welcome tells a phone, its Home Screen, and an iPhone or iPad as device.js does", () => {
  const drawing =
    readRepoFile("shared/page/draw-home-screen-asks.js") +
    readRepoFile("shared/page/pick-theme.js");
  const device = readRepoFile("shared/page/device.js");
  for (const check of [
    '"(hover: none) and (pointer: coarse)"',
    '"(display-mode: standalone)"',
    ".standalone",
    "/iPhone|iPad|iPod/.test(navigator.userAgent)",
    'navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1',
  ]) {
    assert.ok(device.includes(check), `device.js: ${check}`);
    assert.ok(drawing.includes(check), `the plain scripts: ${check}`);
  }
});

/**
 * Runs the welcome's plain script in a browser's place, as a device with this agent, naming each
 * step's icon by its class.
 * @param {string} userAgent
 * @param {{ platform?: string, maxTouchPoints?: number }} [device]
 */
function readStepsFor(userAgent, { platform = "", maxTouchPoints = 5 } = {}) {
  const context = createContext({ navigator: { userAgent, platform, maxTouchPoints } });
  runInContext(readRepoFile("shared/page/draw-home-screen-asks.js"), context);
  const device = runInContext("readTouchDevice()", context);
  const steps = [...runInContext(`listBrowserSteps("${device}")`, context)].map(
    (/** @type {{ step: string, note?: string }} */ { step, note }) => ({
      step: step.replace(/<svg\s+class="([\w-]+)"[\s\S]*?<\/svg>/, "[$1]"),
      ...(note && { note }),
    }),
  );
  return { device, steps };
}

const SHARE_STEPS = [{ step: "Tap [share-glyph] Share" }, { step: "Tap Add to Home Screen" }];
const MENU_STEPS = [
  { step: "Tap [page-menu-glyph] Page menu", note: "At the left of the address bar" },
  ...SHARE_STEPS,
];

const SAFARI_26 = IPHONE.userAgent;
/** @param {string} token what the agent says in place of Safari 26.0's version */
const writeSafariAgent = (token) => SAFARI_26.replace("Version/26.0", token);

// Other browsers on an iPhone name themselves beside Safari's words. Some keep Safari's version too,
// as each does here, so only its own name can tell the welcome it isn't Safari.
const OTHER_IPHONE_BROWSERS = {
  Chrome: "CriOS/141.0.7390.96",
  Firefox: "FxiOS/145.0",
  Edge: "EdgiOS/141.0.3537.71",
  Opera: "OPT/5.3.1",
  "Opera Mini": "OPiOS/16.0.15",
  DuckDuckGo: "DuckDuckGo/7",
  "the Google app": "GSA/388.0.773459078",
};

// Each device and browser, with the device the welcome reads and the steps it shows.
/** @type {{ name: string, agent: string, platform?: string, device: string, steps: { step: string, note?: string }[] }[]} */
const DEVICES = [
  ...Object.entries(OTHER_IPHONE_BROWSERS).map(([browser, token]) => ({
    name: `${browser} on an iPhone`,
    agent: SAFARI_26.replace(" Mobile/", ` ${token} Mobile/`),
    device: "ios",
    steps: SHARE_STEPS,
  })),
  {
    name: "Safari 26 on an iPhone",
    agent: SAFARI_26,
    device: "ios-share-in-menu",
    steps: MENU_STEPS,
  },
  {
    name: "Safari 26.1",
    agent: writeSafariAgent("Version/26.1"),
    device: "ios-share-in-menu",
    steps: MENU_STEPS,
  },
  {
    name: "Safari 27",
    agent: writeSafariAgent("Version/27.0"),
    device: "ios-share-in-menu",
    steps: MENU_STEPS,
  },
  {
    name: "Safari 18 on an iPhone",
    agent: OLDER_IPHONE.userAgent,
    device: "ios",
    steps: SHARE_STEPS,
  },
  {
    name: "an iPhone without Safari's version",
    agent: writeSafariAgent(""),
    device: "ios",
    steps: SHARE_STEPS,
  },
  {
    name: "Safari 26 on an iPad",
    agent: IPAD_AGENT,
    platform: "MacIntel",
    device: "ios",
    steps: SHARE_STEPS,
  },
  {
    name: "Chrome on Android",
    agent: ANDROID_AGENT,
    device: "android",
    steps: [{ step: "Tap [menu-glyph] Menu" }, { step: "Tap Add to Home screen" }],
  },
];

test("only Safari 26 or later on an iPhone starts at the menu by the address bar", () => {
  for (const { name, agent, platform, device, steps } of DEVICES)
    assert.deepEqual(readStepsFor(agent, { platform }), { device, steps }, name);
});
