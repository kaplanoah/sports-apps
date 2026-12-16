// The Home Screen welcome and settings' Home Screen help: the selector other tests find the welcome
// by, the ? that ends, wherever the page asks to be added there, settings' Notifications note where
// notifications come only from the Home Screen, the welcome it opens over settings, which rises and
// closes as a sheet does, and a first visit's welcome.

import { expect } from "@playwright/test";
import { takeAwayPush } from "./devices.mjs";
import { holdClock, matchPath } from "./harness.mjs";
import { holdRequests } from "./hold-requests.mjs";
import { MENU_STEPS, SHARE_STEPS } from "./home-screen-steps.mjs";
import { SETTINGS } from "./settings.mjs";
import { SLID_CLOSED, hasStartedClosing } from "./sheet-motions.mjs";
import { listTapsOffButtons } from "./tap-states.mjs";
import { drag } from "./touch.mjs";

export const WELCOME = "#homeScreenWelcome";

// An iPhone's steps as the welcome's list shows each, its note after it.
export const IPHONE_BROWSER_STEPS = MENU_STEPS.map(({ step, note }) =>
  note ? `${step} ${note}` : step,
);
const HOME_SCREEN_NOTE = /add this site to your home screen/;

/**
 * @typedef {{
 *   page: import("@playwright/test").Page,
 *   openApp: (
 *     page: import("@playwright/test").Page,
 *     options?: { isShowingWelcome?: boolean },
 *   ) => Promise<unknown>,
 *   openSettings: (page: import("@playwright/test").Page) => Promise<unknown>,
 * }} App
 */

/**
 * Starts reading a value the page keeps on the device as the welcome closes, before a reload begun
 * then could leave, and returns that read. Observers run in the order they were made, so the page's
 * own runs first.
 * @param {import("@playwright/test").Page} page
 * @param {string} key
 */
export async function watchStoredAsWelcomeCloses(page, key) {
  await page.evaluate(
    ({ selector, storageKey }) => {
      const welcome = /** @type {HTMLDialogElement} */ (document.querySelector(selector));
      Object.assign(window, {
        storedAsWelcomeCloses: new Promise((resolve) =>
          new MutationObserver(() => {
            if (!welcome.open) resolve(localStorage.getItem(storageKey));
          }).observe(welcome, { attributeFilter: ["open"] }),
        ),
      });
    },
    { selector: WELCOME, storageKey: key },
  );
  return () =>
    page.evaluate(
      () =>
        /** @type {{ storedAsWelcomeCloses: Promise<string | null> }} */ (
          /** @type {unknown} */ (window)
        ).storedAsWelcomeCloses,
    );
}

/** @param {import("@playwright/test").Page} page */
const findHelp = (page) => page.getByRole("button", { name: "How to get notifications" });

/**
 * Opens settings and taps the Notifications note's ?.
 * @param {App} app
 */
async function openWelcomeFromHelp({ page, openApp, openSettings }) {
  await takeAwayPush(page);
  await openApp(page);
  await openSettings(page);
  await findHelp(page).click();
  await expect(page.locator(WELCOME)).toBeVisible();
}

/**
 * How far apart the note's lines of words sit, and how tall the note is for each, against its
 * line height.
 * @param {import("@playwright/test").Page} page
 */
const measureNoteLines = (page) =>
  page.locator("#notifyNote").evaluate((note) => {
    const texts = document.createTreeWalker(note, NodeFilter.SHOW_TEXT);
    const tops = new Set();
    while (texts.nextNode()) {
      const words = document.createRange();
      words.selectNodeContents(texts.currentNode);
      for (const line of words.getClientRects()) tops.add(line.top);
    }
    const lineTops = [...tops].sort((above, below) => above - below);
    const round = (pixels) => Math.round(pixels * 10) / 10;
    return {
      lineHeight: round(parseFloat(getComputedStyle(note).lineHeight)),
      apart: [...new Set(lineTops.slice(1).map((top, index) => round(top - lineTops[index])))],
      perLine: round(note.getBoundingClientRect().height / lineTops.length),
    };
  });

/**
 * On an iPhone's or iPad's browser, the note says why notifications need the Home Screen and ends
 * with a ?, 15px and a pixel up in its 44px tap, that keeps each line at the note's line height and
 * opens the welcome with Safari's steps over settings, which its caret and Escape each close back to
 * settings.
 * @param {App} app
 */
export async function checkHelpOpensWelcome(app) {
  const { page } = app;
  await takeAwayPush(page);
  await app.openApp(page);
  await app.openSettings(page);
  await expect(page.locator("#notifyNote")).toHaveText(HOME_SCREEN_NOTE);
  await expect(findHelp(page)).toBeVisible();
  await expect(findHelp(page)).toHaveCSS("width", "44px");
  await expect(findHelp(page)).toHaveCSS("height", "44px");
  await expect(findHelp(page).locator("svg")).toHaveCSS("width", "15px");
  await expect(findHelp(page).locator("svg")).toHaveCSS("top", "-1px");
  expect(await listTapsOffButtons(page)).toEqual([]);
  const { lineHeight, apart, perLine } = await measureNoteLines(page);
  expect({ apart, perLine }).toEqual({ apart: [lineHeight], perLine: lineHeight });
  await findHelp(page).click();
  const welcome = page.locator(WELCOME);
  await expect(welcome).toBeVisible();
  await expect(welcome).toContainText(SHARE_STEPS[0].step);
  await expect(page.locator(SETTINGS)).toBeVisible();

  await welcome.getByRole("button", { name: "Close" }).click();
  await expect(welcome).toBeHidden();
  await expect(page.locator(SETTINGS)).toBeVisible();
  await findHelp(page).click();
  await welcome.press("Escape");
  await expect(welcome).toBeHidden();
  await expect(page.locator(SETTINGS)).toBeVisible();
}

/**
 * On a phone, the welcome a first visit opens on is there from the first paint, while the one the
 * ? opens rises over settings as a sheet does, leaving them in sight, and the caret and Continue in
 * browser each slide it down.
 * @param {App} app
 */
export async function checkWelcomeRises({ page, openApp, openSettings }) {
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await takeAwayPush(page);
  await openApp(page, { isShowingWelcome: true });
  const welcome = page.locator(WELCOME);
  await expect(welcome).toHaveCSS("animation-name", "none");
  await welcome.getByRole("button", { name: "Continue in browser" }).click();

  await openSettings(page);
  for (const button of [".welcome-close", ".welcome-continue"]) {
    await findHelp(page).click();
    await expect(welcome).toHaveCSS("animation-name", "sheet-rise");
    expect(
      await welcome.evaluate((dialog) => getComputedStyle(dialog, "::backdrop").backgroundColor),
    ).toBe("rgba(0, 0, 0, 0)");
    const isSliding = await welcome.evaluate(
      (dialog, { selector, slidClosed }) => {
        /** @type {HTMLButtonElement} */ (dialog.querySelector(selector)).click();
        return dialog.hasAttribute("open") && dialog.style.transform === slidClosed;
      },
      { selector: button, slidClosed: SLID_CLOSED },
    );
    expect(isSliding, button).toBe(true);
    await expect(welcome).toBeHidden();
    await expect(page.locator(SETTINGS)).toBeVisible();
  }
}

/**
 * The welcome's Continue in browser and its caret each start closing the welcome on the frame of
 * their tap, while their press shows.
 * @param {App} app
 */
export async function checkWelcomeClosesOnTap({ page, openApp, openSettings }) {
  await takeAwayPush(page);
  await openApp(page, { isShowingWelcome: true });
  const welcome = page.locator(WELCOME);

  await checkCloseStartsOnTap(page, welcome.locator(".welcome-continue"));
  await openSettings(page);
  await findHelp(page).click();
  await checkCloseStartsOnTap(page, welcome.locator(".welcome-close"));
}

/**
 * @param {import("@playwright/test").Page} page
 * @param {import("@playwright/test").Locator} button
 */
async function checkCloseStartsOnTap(page, button) {
  const welcome = page.locator(WELCOME);
  await expect(welcome).toBeVisible();
  await holdClock(page);

  await button.click();
  await page.clock.runFor(16);

  await expect(button).toHaveCSS("opacity", "0.3");
  expect(await hasStartedClosing(welcome)).toBe(true);
  await page.clock.runFor(1000);
  await expect(welcome).toBeHidden();
  await page.clock.resume();
}

/**
 * Notes, on each frame until the returned function stops and reads them, how far down the welcome
 * sits while it's open, and where settings are.
 * @param {import("@playwright/test").Page} page
 * @returns {Promise<() => Promise<{ welcomeTop: number | null, settings: string }[]>>}
 */
async function trackWelcomeFrames(page) {
  await page.evaluate(
    ({ welcomeSelector, settingsSelector }) => {
      const welcome = /** @type {HTMLDialogElement} */ (document.querySelector(welcomeSelector));
      const settings = /** @type {HTMLElement} */ (document.querySelector(settingsSelector));
      const frames = /** @type {object[]} */ ([]);
      const note = () => {
        const box = settings.getBoundingClientRect();
        frames.push({
          welcomeTop: welcome.open ? welcome.getBoundingClientRect().top : null,
          settings: [box.left, box.top, box.width, box.height].join(" "),
        });
        if (/** @type {any} */ (window).trackedFrames === frames) requestAnimationFrame(note);
      };
      Object.assign(window, { trackedFrames: frames });
      requestAnimationFrame(note);
    },
    { welcomeSelector: WELCOME, settingsSelector: SETTINGS },
  );
  return () =>
    page.evaluate(() => {
      const frames = /** @type {any} */ (window).trackedFrames;
      Object.assign(window, { trackedFrames: null });
      return frames;
    });
}

/**
 * Whether each number is at least the one before it, or, going `up`, at most.
 * @param {number[]} tops
 * @param {{ up?: boolean }} [options]
 */
const isOneWay = (tops, { up = false } = {}) =>
  tops.every((top, index) => index === 0 || (up ? top <= tops[index - 1] : top >= tops[index - 1]));

/**
 * On a phone, a slow swipe down too short to close moves the welcome down with the finger and
 * springs it back to the top, and a flick down slides it away to settings, the welcome never
 * stepping back on any frame and settings never moving.
 * @param {App} app
 */
export async function checkWelcomeSwipesDown(app) {
  const { page } = app;
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await openWelcomeFromHelp(app);
  const welcome = page.locator(WELCOME);
  await expect.poll(async () => (await welcome.boundingBox())?.y).toBe(0);

  let readFrames = await trackWelcomeFrames(page);
  const lift = await drag(
    page,
    { x: 300, y: 300 },
    { y: 40 },
    { durationMs: 1000, isFrameByFrame: true },
  );
  await expect.poll(async () => (await welcome.boundingBox())?.y).toBeGreaterThan(0);
  const dragged = await readFrames();
  readFrames = await trackWelcomeFrames(page);
  await lift();
  await expect.poll(async () => (await welcome.boundingBox())?.y).toBe(0);
  const sprungBack = await readFrames();
  expect(dragged.filter((frame) => frame.welcomeTop > 0).length).toBeGreaterThan(1);
  expect(isOneWay(dragged.map((frame) => frame.welcomeTop))).toBe(true);
  expect(sprungBack.at(0)?.welcomeTop).toBeGreaterThan(0);
  expect(
    isOneWay(
      sprungBack.map((frame) => frame.welcomeTop),
      { up: true },
    ),
  ).toBe(true);
  await expect(welcome).toBeVisible();

  readFrames = await trackWelcomeFrames(page);
  const liftFlick = await drag(page, { x: 300, y: 300 }, { y: 300 });
  await liftFlick();
  await expect(welcome).toBeHidden();
  const flicked = await readFrames();
  const slid = flicked.filter((frame) => frame.welcomeTop !== null);
  expect(isOneWay(slid.map((frame) => frame.welcomeTop))).toBe(true);
  expect(slid.filter((frame) => frame.welcomeTop > 0).length).toBeGreaterThan(1);

  const settingsPlaces = [...dragged, ...sprungBack, ...flicked].map((frame) => frame.settings);
  expect(new Set(settingsPlaces).size).toBe(1);
  await expect(page.locator(SETTINGS)).toBeVisible();
}

/**
 * In Safari, a theme picked on the welcome the ? opened loads the page again, still on the welcome,
 * which stays closed through the next load once it closes.
 * @param {App & { darkLook: string }} app
 */
export async function checkPickKeepsWelcome(app) {
  const { page, darkLook } = app;
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "standalone", { get: () => false });
  });
  await page.emulateMedia({ colorScheme: "light" });
  await takeAwayPush(page);
  // A load that marks the welcome closed would hide what the page keeps through its reload.
  await app.openApp(page, { isShowingWelcome: true });
  const welcome = page.locator(WELCOME);
  await welcome.getByRole("button", { name: "Continue in browser" }).click();
  await app.openSettings(page);
  await findHelp(page).click();
  await expect(welcome).toBeVisible();
  await page.evaluate(() => Object.assign(window, { isBeforePick: true }));
  await welcome.getByRole("radio", { name: darkLook }).click();
  await expect.poll(() => page.evaluate(() => "isBeforePick" in window)).toBe(false);
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await expect(welcome).toBeVisible();
  await expect(welcome.getByRole("radio", { name: darkLook })).toBeChecked();

  const readStored = await watchStoredAsWelcomeCloses(page, "homeScreenWelcomeClosed");
  await welcome.getByRole("button", { name: "Close" }).click();
  expect(await readStored()).toBe("closed");
  await expect(welcome).toBeHidden();
  await page.reload({ waitUntil: "domcontentloaded" });
  await expect(welcome).toBeHidden();
}

/**
 * A welcome closed before the page's code arrived rises when the ? opens it again.
 * @param {App} app
 */
export async function checkRiseAfterEarlyClose({ page, openApp, openSettings }) {
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await takeAwayPush(page);
  await openApp(page, { isShowingWelcome: true });
  const release = await holdRequests(page, matchPath("/js/app.js"));
  await page.reload({ waitUntil: "commit" });
  const welcome = page.locator(WELCOME);
  await welcome.getByRole("button", { name: "Continue in browser" }).click();
  await expect(welcome).toBeHidden();
  release();
  await page.waitForLoadState("domcontentloaded");

  await openSettings(page);
  await findHelp(page).click();
  await expect(welcome).toHaveCSS("animation-name", "sheet-rise");
}

/**
 * Before the page's code arrives, the caret closes a first visit's welcome at once, for good.
 * @param {App} app
 */
export async function checkCaretBeforeCode({ page, openApp }) {
  await page.route(matchPath("/js/app.js"), (route) =>
    route.fulfill({ contentType: "text/javascript", body: "" }),
  );
  await openApp(page, { isShowingWelcome: true });
  const welcome = page.locator(WELCOME);
  const readStored = await watchStoredAsWelcomeCloses(page, "homeScreenWelcomeClosed");
  await welcome.getByRole("button", { name: "Close" }).click();
  expect(await readStored()).toBe("closed");
  await expect(welcome).toBeHidden();
  // The welcome is drawn before the first paint, so it would show by the time the page's code runs.
  await page.reload({ waitUntil: "domcontentloaded" });
  await expect(welcome).toBeHidden();
}

/**
 * Where the welcome's caret sits, opened from the ?: how far over the welcome's room, out past its
 * words, from settings' own caret, and over its heading.
 * @param {App} app
 */
async function measureWelcomeCaret(app) {
  await openWelcomeFromHelp(app);
  return app.page.locator(WELCOME).evaluate((welcome, settingsSelector) => {
    const style = getComputedStyle(welcome);
    const room = welcome.getBoundingClientRect();
    const close = welcome.querySelector(".welcome-close").getBoundingClientRect();
    const heading = welcome.querySelector(".welcome-title").getBoundingClientRect();
    const settingsClose = document
      .querySelector(`${settingsSelector} .sheet-close`)
      .getBoundingClientRect();
    return {
      overRoom: room.top + parseFloat(style.paddingTop) - close.top,
      pastWords: room.left + parseFloat(style.paddingLeft) - close.left,
      besideSettingsCaret: close.left - settingsClose.left,
      overHeading: heading.top - close.bottom,
    };
  }, SETTINGS);
}

/**
 * On a phone, the welcome's caret, opened from the ?, sits over settings' own caret, 14px over the
 * welcome's room and 14px over its heading.
 * @param {App} app
 */
export async function checkCaretPlace(app) {
  const { overRoom, besideSettingsCaret, overHeading } = await measureWelcomeCaret(app);
  expect({ overRoom, besideSettingsCaret, overHeading }).toEqual({
    overRoom: 14,
    besideSettingsCaret: 0,
    overHeading: 14,
  });
}

/**
 * On a tablet, where the welcome keeps to a column in the middle, its caret reaches 12px out past
 * its words, as a sheet's does, 14px over the welcome's room and 14px over its heading.
 * @param {App} app
 */
export async function checkCaretPlaceOnTablet(app) {
  const { overRoom, pastWords, overHeading } = await measureWelcomeCaret(app);
  expect({ overRoom, pastWords, overHeading }).toEqual({
    overRoom: 14,
    pastWords: 12,
    overHeading: 14,
  });
}

/**
 * An iPad with a trackpad, where the welcome isn't drawn, says why notifications need the Home
 * Screen with no ? to open it.
 * @param {App} app
 */
export async function checkNoHelpWithoutTouch({ page, openApp, openSettings }) {
  await takeAwayPush(page);
  await openApp(page);
  await openSettings(page);
  await expect(page.locator("#notifyNote")).toHaveText(HOME_SCREEN_NOTE);
  await expect(findHelp(page)).toHaveCount(0);
}

// Safari's icons, as Safari 26's steps show each.
export const SAFARI_ICONS = MENU_STEPS.flatMap(({ icon }) => (icon ? [icon] : []));
// The buttons' names Safari 26's settings' box sets in bold, each step's words after its "Tap".
export const SAFARI_BUTTON_NAMES = MENU_STEPS.map(({ step }) => step.replace(/^Tap (the )?/, ""));

/**
 * Safari's icons each sit 1px down in the settings' box, as set by eye to center on their words'
 * capitals in each app's font.
 * @param {import("@playwright/test").Page} page
 */
export async function checkSafariIconsInBox(page) {
  for (const icon of SAFARI_ICONS)
    await expect(page.locator(`#homeScreenTip .home-screen-steps .${icon}`)).toHaveCSS(
      "vertical-align",
      "-1px",
    );
}

/**
 * How far below its word's capitals' middle each of Safari's icons in `container` centers its ink,
 * in CSS pixels.
 * @param {import("@playwright/test").Page} page
 * @param {string} container
 */
const measureSafariIconCentering = (page, container) =>
  page.evaluate(
    async ([selector, icons]) => {
      const scale = 8;
      /** @param {OffscreenCanvas} canvas */
      function findInkMiddleRow(canvas) {
        const context = /** @type {OffscreenCanvasRenderingContext2D} */ (canvas.getContext("2d"));
        const { data } = context.getImageData(0, 0, canvas.width, canvas.height);
        const inkedRows = [];
        for (let row = 0; row < canvas.height; row += 1) {
          const rowData = data.subarray(row * canvas.width * 4, (row + 1) * canvas.width * 4);
          if (rowData.some((value, at) => at % 4 === 3 && value > 0)) inkedRows.push(row);
        }
        return (inkedRows[0] + inkedRows[inkedRows.length - 1] + 1) / 2;
      }
      /** @param {SVGSVGElement} svg */
      async function findIconMiddle(svg) {
        const { top, width, height } = svg.getBoundingClientRect();
        const picture = /** @type {SVGSVGElement} */ (svg.cloneNode(true));
        picture.setAttribute("xmlns", "http://www.w3.org/2000/svg");
        picture.setAttribute("width", String(width * scale));
        picture.setAttribute("height", String(height * scale));
        picture.setAttribute("color", "black");
        const image = new Image();
        image.src = `data:image/svg+xml,${encodeURIComponent(picture.outerHTML)}`;
        await image.decode();
        const canvas = new OffscreenCanvas(width * scale, height * scale);
        /** @type {OffscreenCanvasRenderingContext2D} */ (canvas.getContext("2d")).drawImage(
          image,
          0,
          0,
        );
        return top + findInkMiddleRow(canvas) / scale;
      }
      /** @param {Text} word */
      function findBaseline(word) {
        // A flex step makes its text an item of its own, so the mark joins the text in a wrapper
        // that lays it out the same.
        const wrapper = document.createElement("span");
        const baselineMark = document.createElement("span");
        baselineMark.style.display = "inline-block";
        word.replaceWith(wrapper);
        wrapper.append(baselineMark, word);
        const baseline = baselineMark.getBoundingClientRect().bottom;
        wrapper.replaceWith(word);
        return baseline;
      }
      /** @param {SVGSVGElement} svg */
      function findCapitalMiddle(svg) {
        const walker = document.createTreeWalker(
          /** @type {HTMLElement} */ (svg.parentElement),
          NodeFilter.SHOW_TEXT,
        );
        walker.currentNode = svg;
        let text = walker.nextNode();
        while (text && !text.textContent?.trim()) text = walker.nextNode();
        const word = /** @type {Text} */ (text);
        const style = getComputedStyle(/** @type {HTMLElement} */ (word.parentElement));
        const fontSize = parseFloat(style.fontSize);
        const canvas = new OffscreenCanvas(fontSize * 2 * scale, fontSize * 2 * scale);
        const context = /** @type {OffscreenCanvasRenderingContext2D} */ (canvas.getContext("2d"));
        context.scale(scale, scale);
        context.font = style.font;
        context.fillText(word.data.trim()[0], 0, fontSize * 1.5);
        return findBaseline(word) + findInkMiddleRow(canvas) / scale - fontSize * 1.5;
      }
      /** @type {Record<string, number>} */
      const offsets = {};
      for (const icon of icons) {
        const svg = /** @type {SVGSVGElement} */ (document.querySelector(`${selector} .${icon}`));
        offsets[icon] = (await findIconMiddle(svg)) - findCapitalMiddle(svg);
      }
      return offsets;
    },
    [container, SAFARI_ICONS],
  );

/**
 * The Page menu's and Add to Home Screen's icons center their ink on their words level with Share's
 * or up to half a pixel lower, never above, in the welcome and the settings' box, as the owner set
 * them by eye.
 * @param {App} app
 */
export async function checkSafariIconsBesideShare({ page, openApp, openSettings }) {
  await openApp(page, { isShowingWelcome: true });
  const welcomeOffsets = await measureSafariIconCentering(page, `${WELCOME} .welcome-step`);
  await page.locator(WELCOME).getByRole("button", { name: "Continue in browser" }).click();
  await openSettings(page);
  const boxOffsets = await measureSafariIconCentering(page, "#homeScreenTip .home-screen-steps");
  for (const offsets of [welcomeOffsets, boxOffsets])
    for (const icon of ["page-menu-glyph", "add-glyph"]) {
      const belowShare = offsets[icon] - offsets["share-glyph"];
      expect(belowShare, icon).toBeGreaterThanOrEqual(0);
      expect(belowShare, icon).toBeLessThan(0.5);
    }
}

/**
 * Android's menu dots reach into their icon's sides in the settings' box, and sit as set by eye
 * in each.
 * @param {App} app
 */
export async function checkMenuDots({ page, openApp, openSettings }) {
  await openApp(page, { isShowingWelcome: true });
  const welcomeDots = page.locator(`${WELCOME} .menu-glyph`);
  await expect(welcomeDots).toHaveCSS("top", "-0.5px");
  await expect(welcomeDots).toHaveCSS("margin", "0px");
  await page.locator(WELCOME).getByRole("button", { name: "Continue in browser" }).click();
  await openSettings(page);
  const boxDots = page.locator("#homeScreenTip .menu-glyph");
  await expect(boxDots).toHaveCSS("margin", "0px -1.5px");
  await expect(boxDots).toHaveCSS("vertical-align", "-1.5px");
}
