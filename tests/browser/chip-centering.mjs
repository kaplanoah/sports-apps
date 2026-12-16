import { describeOffMiddle, isOff, measureWords, roundPx } from "./capitals.mjs";

/**
 * Every shown chip (shared/page/chip.css) whose words a screen would draw off its middle: its
 * capitals' middle off the middle of the room inside its borders, or its baseline off a whole pixel
 * from its top, which a screen snaps a pixel up or down.
 * @param {import("@playwright/test").Page} page
 * @returns {Promise<string[]>}
 */
export const listChipsOffCenter = async (page) =>
  (await measureWords(page.locator(".chip"))).flatMap(({ name, capitals }) => {
    if (!capitals) return [];
    const offWhole = capitals.baselineFromTop - Math.round(capitals.baselineFromTop);
    const problems = [
      isOff(capitals.offMiddle) ? describeOffMiddle(capitals.offMiddle) : "",
      isOff(offWhole)
        ? `baseline ${roundPx(capitals.baselineFromTop)}px from its top, off a whole pixel`
        : "",
    ].filter(Boolean);
    return problems.length ? [`${name}: ${problems.join(", ")}`] : [];
  });
