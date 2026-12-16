import { describeOffMiddle, isOff, measureWords } from "./capitals.mjs";
import { CENTERED_PARTS } from "./word-centering.mjs";

/** Chips and the rows the words' lift centers have checks of their own. */
const CHECKED_ELSEWHERE = [".chip", ...CENTERED_PARTS].join(", ");

/**
 * Every shown button filled or outlined, but one checked elsewhere, whose words take one line,
 * unlike a date's day over its number: the words of each, and those whose capitals sit off the
 * middle of the room inside its borders. A test expects its buttons among those measured, so a
 * change that keeps one from being measured fails it.
 * @param {import("@playwright/test").Page} page
 * @returns {Promise<{ measured: string[], offCenter: string[] }>}
 */
export const measureButtonCentering = async (page) => {
  const buttons = await measureWords(
    page.locator(`:is(button, label, a[href]):not(${CHECKED_ELSEWHERE})`),
  );
  const measured = buttons.flatMap(({ name, lines, isBoxed, capitals }) =>
    capitals && isBoxed && lines === 1 ? [{ name, ...capitals }] : [],
  );
  return {
    measured: measured.map((button) => button.words),
    offCenter: measured
      .filter((button) => isOff(button.offMiddle))
      .map((button) => `${button.name}: ${describeOffMiddle(button.offMiddle)}`),
  };
};
