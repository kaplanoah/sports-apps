import { expect } from "@playwright/test";
import { holdRequests } from "./hold-requests.mjs";
import { setHidden } from "./visibility.mjs";

// A part the page draws whole is put back with the classes its code gave it, like a pager's held
// class, and none its markup gave it when it was saved, since a release may have changed those
// (shared/page/show-last-drawn.js). These tests save the season pill with classes from a layout
// that has changed and reload with the page's modules held, so only that putting back shows.

const PILL = "#bracketStandingsPill";

/**
 * Has the next load find the pill saved as `saved`, with the markup it shows now, before the
 * page's own code runs.
 * @param {import("@playwright/test").Page} page
 * @param {{ classes: string, markupClasses?: string }} saved
 */
async function saveObsoletePill(page, saved) {
  const markup = await page.locator(PILL).innerHTML();
  await page.addInitScript(
    (pill) => {
      const drawn = JSON.parse(localStorage.getItem("lastDrawn") ?? "{}");
      drawn.bracketStandingsPill = {
        hidden: false,
        scrolls: [],
        savedAt: Date.now(),
        ...pill,
      };
      localStorage.setItem("lastDrawn", JSON.stringify(drawn));
    },
    { markup, ...saved },
  );
}

/**
 * Loads the page again with its modules held, checks the pill's classes from the copy once the
 * page has put it back, and lets the modules go.
 * @param {import("@playwright/test").Page} page
 * @param {(pill: import("@playwright/test").Locator) => Promise<unknown>} expectClasses
 */
async function expectCopyClassesWithModulesHeld(page, expectClasses) {
  const release = await holdRequests(page, /\/js\/app\.js/);
  await page.reload({ waitUntil: "commit" });
  await page.waitForFunction(() => document.readyState !== "loading");
  await expectClasses(page.locator(PILL));
  release();
}

/**
 * @param {import("@playwright/test").Page} page
 * @param {() => Promise<unknown>} openPage
 */
export async function expectSavedClassesFitLayout(page, openPage) {
  await openPage();
  await saveObsoletePill(page, {
    classes: "pager-bar settings-obsolete held",
    markupClasses: "pager-bar settings-obsolete",
  });
  await expectCopyClassesWithModulesHeld(page, async (pill) => {
    await expect(pill).toHaveClass(/\bheld\b/);
    await expect(pill).toHaveClass(/\bpager-bar\b/);
    await expect(pill).not.toHaveClass(/settings-obsolete/);
  });
}

/**
 * @param {import("@playwright/test").Page} page
 * @param {() => Promise<unknown>} openPage
 */
export async function expectLegacySavedClassesAreLeftOut(page, openPage) {
  await openPage();
  await saveObsoletePill(page, { classes: "pager-bar settings-obsolete held" });
  await expectCopyClassesWithModulesHeld(page, async (pill) => {
    await expect(pill).toHaveClass("pager-bar");
    await expect(pill).not.toHaveClass(/settings-obsolete|held/);
  });
}

/**
 * @param {import("@playwright/test").Page} page
 * @param {() => Promise<unknown>} openPage
 */
export async function expectMarkupClassesSaved(page, openPage) {
  await openPage();
  await page.locator(PILL).evaluate((pill) => pill.classList.add("held"));
  await setHidden(page, true);
  const saved = await page.evaluate(
    () => JSON.parse(localStorage.getItem("lastDrawn") ?? "{}").bracketStandingsPill,
  );
  expect(saved).toMatchObject({ classes: "pager-bar held", markupClasses: "pager-bar" });
}

/**
 * A class put back from a saved copy is not the markup's, so saving again keeps it out of
 * `markupClasses`.
 * @param {import("@playwright/test").Page} page
 * @param {() => Promise<unknown>} openPage
 */
export async function expectPutBackClassesStayRuntime(page, openPage) {
  await openPage();
  await saveObsoletePill(page, { classes: "pager-bar held", markupClasses: "pager-bar" });
  await expectCopyClassesWithModulesHeld(page, (pill) => expect(pill).toHaveClass(/\bheld\b/));
  await page.evaluate(() => localStorage.removeItem("lastDrawn"));
  // The page saves once it has drawn, which the released modules do a moment after the reload.
  await expect
    .poll(async () => {
      await setHidden(page, true);
      return page.evaluate(
        () => JSON.parse(localStorage.getItem("lastDrawn") ?? "{}").bracketStandingsPill,
      );
    })
    .toMatchObject({ markupClasses: "pager-bar" });
}
