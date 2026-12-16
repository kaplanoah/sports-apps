import { describeOffMiddle, isOff, measureCapitals } from "./capital-centering.mjs";
import { countTextLines } from "./text-lines.mjs";
import { CENTERED_PARTS } from "./word-centering.mjs";

/** Chips and the rows the words' lift centers have checks of their own. */
const CHECKED_ELSEWHERE = [".chip", ...CENTERED_PARTS].join(", ");

/**
 * Whether each element `locator` finds is filled or outlined on every side, as controls.css's
 * buttons are, rather than words alone.
 * @param {import("@playwright/test").Locator} locator
 */
const listBoxed = (locator) =>
  locator.evaluateAll((elements) => {
    /** @param {string} color */
    const isShown = (color) => !/^rgba\(.*, 0\)$|^transparent$/.test(color);
    return elements.map((element) => {
      const style = getComputedStyle(element);
      const sides = ["top", "right", "bottom", "left"];
      return (
        isShown(style.backgroundColor) ||
        (sides.every((side) => parseFloat(style.getPropertyValue(`border-${side}-width`)) > 0) &&
          isShown(style.borderTopColor))
      );
    });
  });

/**
 * Every shown button filled or outlined, but one checked elsewhere, whose words take one line,
 * unlike a date's day over its number: the words of each, and those whose capitals sit off the
 * middle of the room inside its borders. A test expects its buttons among those measured, so a
 * change that keeps one from being measured fails it.
 * @param {import("@playwright/test").Page} page
 * @returns {Promise<{ measured: string[], offCenter: string[] }>}
 */
export const measureButtonCentering = async (page) => {
  const buttons = page.locator(`:is(button, label, a[href]):not(${CHECKED_ELSEWHERE})`);
  const boxed = await listBoxed(buttons);
  const lines = await countTextLines(buttons);
  const measured = (await measureCapitals(buttons)).filter(
    /** @returns {button is import("./capital-centering.mjs").Capitals} */
    (button, index) => button !== null && boxed[index] && lines[index] === 1,
  );
  return {
    measured: measured.map((button) => button.words),
    offCenter: measured
      .filter((button) => isOff(button.offMiddle))
      .map((button) => `${button.name}: ${describeOffMiddle(button.offMiddle)}`),
  };
};
