import { expect } from "@playwright/test";

/**
 * Catches each file picker the page opens from here on, and returns a wait for the next one.
 * Playwright catches pickers only once the browser has heard it asked to, which a tap sent right
 * after `page.waitForEvent("filechooser")` can beat, opening a picker the test never sees. So a
 * test asks once, before it opens the page, and each tap waits for the picker after the last.
 * @param {import("@playwright/test").Page} page
 * @returns {() => Promise<import("@playwright/test").FileChooser>}
 */
export function watchFileChoosers(page) {
  /** @type {import("@playwright/test").FileChooser[]} */
  const choosers = [];
  let taken = 0;
  page.on("filechooser", (chooser) => choosers.push(chooser));
  return async () => {
    await expect.poll(() => choosers.length).toBeGreaterThan(taken);
    return choosers[taken++];
  };
}
