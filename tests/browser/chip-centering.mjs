import { describeOffMiddle, isOff, measureCapitals, roundPx } from "./capital-centering.mjs";

/**
 * Every shown chip (shared/page/chip.css) whose words a screen would draw off its middle: its
 * capitals' middle off the middle of the room inside its borders, or its baseline off a whole pixel
 * from its top, which a screen snaps a pixel up or down.
 * @param {import("@playwright/test").Page} page
 * @returns {Promise<string[]>}
 */
export const listChipsOffCenter = async (page) =>
  (await measureCapitals(page.locator(".chip"))).flatMap((chip) => {
    if (!chip) return [];
    const offWhole = chip.baselineFromTop - Math.round(chip.baselineFromTop);
    const problems = [
      isOff(chip.offMiddle) ? describeOffMiddle(chip.offMiddle) : "",
      isOff(offWhole)
        ? `baseline ${roundPx(chip.baselineFromTop)}px from its top, off a whole pixel`
        : "",
    ].filter(Boolean);
    return problems.length ? [`${chip.name}: ${problems.join(", ")}`] : [];
  });
