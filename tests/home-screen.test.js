import test from "node:test";
import assert from "node:assert/strict";
import { createContext, runInContext } from "node:vm";
import { readRepoFile } from "./repo-files.js";
import { removeTags } from "./text.js";
import {
  ANDROID_AGENT,
  IPAD,
  IPAD_AGENT,
  IPHONE,
  OLDER_IPHONE_AGENT,
  WIDE_IPHONE,
} from "./browser/devices.mjs";
import {
  ANDROID_STEPS,
  ANDROID_TIP,
  HOME_SCREEN_BENEFIT,
  MENU_STEPS,
  MENU_TIP,
  SHARE_STEPS,
  SHARE_TIP,
} from "./browser/home-screen-steps.mjs";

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

/** @param {string} markup */
const listIcons = (markup) =>
  [...markup.matchAll(/<svg\s+class="([\w-]+)"/g)].map(([, icon]) => icon);
/**
 * The words between the markup's tags, with its spaces as a browser shows them.
 * @param {string} markup
 */
const readText = (markup) => removeTags(markup).replace(/\s+/g, " ").trim();

/**
 * Runs the welcome's plain script in a browser's place, as a device with this agent, for the steps
 * it lists, each with its icon's class, and the settings' box's line with its icons' classes.
 * @param {string} userAgent
 * @param {{ platform?: string, maxTouchPoints?: number, screen?: { width: number, height: number } }} [device]
 */
function readStepsFor(
  userAgent,
  { platform = "", maxTouchPoints = 5, screen = IPHONE.screen } = {},
) {
  const context = createContext({ navigator: { userAgent, platform, maxTouchPoints }, screen });
  runInContext(readRepoFile("shared/page/draw-home-screen-asks.js"), context);
  const device = runInContext("readTouchDevice()", context);
  const steps = [...runInContext(`listBrowserSteps("${device}")`, context)].map(
    (/** @type {{ step: string, note?: string }} */ { step, note }) => {
      const [icon] = listIcons(step);
      return { ...(icon && { icon }), step: readText(step), ...(note && { note }) };
    },
  );
  const tip = runInContext(`writeTipSteps("${device}")`, context);
  return { device, steps, tip: readText(tip), tipIcons: listIcons(tip) };
}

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

// Each device and browser, with the device the welcome reads and the steps it and the settings'
// box show.
/**
 * @type {{
 *   name: string,
 *   agent: string,
 *   platform?: string,
 *   screen?: { width: number, height: number },
 *   device: string,
 *   steps: { icon?: string, step: string, note?: string }[],
 *   tip: string,
 * }[]}
 */
const DEVICES = [
  ...Object.entries(OTHER_IPHONE_BROWSERS).map(([browser, token]) => ({
    name: `${browser} on an iPhone`,
    agent: SAFARI_26.replace(" Mobile/", ` ${token} Mobile/`),
    device: "ios",
    steps: SHARE_STEPS,
    tip: SHARE_TIP,
  })),
  {
    name: "Safari 26 on an iPhone",
    agent: SAFARI_26,
    device: "ios-share-in-menu",
    steps: MENU_STEPS,
    tip: MENU_TIP,
  },
  {
    name: "Safari 26.1",
    agent: writeSafariAgent("Version/26.1"),
    device: "ios-share-in-menu",
    steps: MENU_STEPS,
    tip: MENU_TIP,
  },
  {
    name: "Safari 27",
    agent: writeSafariAgent("Version/27.0"),
    device: "ios-share-in-menu",
    steps: MENU_STEPS,
    tip: MENU_TIP,
  },
  {
    name: "Safari 18 on an iPhone",
    agent: OLDER_IPHONE_AGENT,
    device: "ios",
    steps: SHARE_STEPS,
    tip: SHARE_TIP,
  },
  {
    name: "an iPhone without Safari's version",
    agent: writeSafariAgent(""),
    device: "ios",
    steps: SHARE_STEPS,
    tip: SHARE_TIP,
  },
  {
    name: "Safari 26 on an iPad",
    agent: IPAD_AGENT,
    platform: "MacIntel",
    screen: IPAD.screen,
    device: "ios",
    steps: SHARE_STEPS,
    tip: SHARE_TIP,
  },
  {
    name: "Safari 26 on an iPad mini, the narrowest iPad",
    agent: IPAD_AGENT,
    platform: "MacIntel",
    screen: { width: 744, height: 1133 },
    device: "ios",
    steps: SHARE_STEPS,
    tip: SHARE_TIP,
  },
  {
    name: "Safari 26 on the widest iPhone asking for the desktop site",
    agent: IPAD_AGENT,
    platform: "MacIntel",
    screen: WIDE_IPHONE.screen,
    device: "ios-share-in-menu",
    steps: MENU_STEPS,
    tip: MENU_TIP,
  },
  {
    name: "Chrome on Android",
    agent: ANDROID_AGENT,
    device: "android",
    steps: ANDROID_STEPS,
    tip: ANDROID_TIP,
  },
];

test("only Safari 26 or later on an iPhone starts at the menu by the address bar, in the welcome and the settings' box, which shows each step's icon", () => {
  for (const { name, agent, platform, screen, device, steps, tip } of DEVICES)
    assert.deepEqual(
      readStepsFor(agent, { platform, screen }),
      {
        device,
        steps,
        tip: `${tip}. ${HOME_SCREEN_BENEFIT}.`,
        tipIcons: steps.flatMap(({ icon }) => (icon ? [icon] : [])),
      },
      name,
    );
});

test("the step to delete the old app says to tap and hold it, then what each phone's menu calls removing it", () => {
  const context = createContext({});
  runInContext(readRepoFile("shared/page/draw-home-screen-asks.js"), context);
  const readDeleteNote = (/** @type {string} */ device) =>
    runInContext(`writeDeleteNote("${device}")`, context);
  for (const device of ["ios", "ios-share-in-menu"])
    assert.equal(readDeleteNote(device), "Tap and hold the old app, then choose Delete Bookmark");
  assert.equal(readDeleteNote("android"), "Tap and hold the old app, then remove it");
});

// Safari's plus.square leaves room around its plus, which spans less than half its square.
test("the Add to Home Screen icon's plus spans less than half its square, as Safari's does", () => {
  const context = createContext({});
  runInContext(readRepoFile("shared/page/draw-home-screen-asks.js"), context);
  const icon = runInContext("ADD_GLYPH", context);
  const [, side, corner] = icon.match(/<path d="M[\d.]+ [\d.]+h([\d.]+)A([\d.]+)/).map(Number);
  const [, down, across] = icon
    .match(/<path d="M12 [\d.]+v([\d.]+)M[\d.]+ 12h([\d.]+)"/)
    .map(Number);
  const square = side + 2 * corner;
  assert.ok(
    down < square / 2 && across < square / 2,
    `a ${down} by ${across} plus in a ${square} square`,
  );
});
