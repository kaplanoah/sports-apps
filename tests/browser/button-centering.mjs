import { CENTERED_PARTS } from "./word-centering.mjs";

/** Chips and the rows the words' lift centers have checks of their own. */
const CHECKED_ELSEWHERE = [".chip", ...CENTERED_PARTS].join(", ");

/**
 * Every shown button filled or outlined (controls.css), but one checked elsewhere, whose words'
 * capitals sit more than 0.1px off the middle of the room inside its borders.
 * @param {import("@playwright/test").Page} page
 * @returns {Promise<string[]>}
 */
export const listButtonsOffCenter = (page) =>
  page.evaluate(async (checkedElsewhere) => {
    await document.fonts.ready;
    const MOST_OFF_PX = 0.1;
    /** @param {number} value */
    const round = (value) => Math.round(value * 100) / 100;

    /** @param {string} color */
    const isShown = (color) => !/^rgba\(.*, 0\)$|^transparent$/.test(color);

    /** @param {Element} button */
    const isFilledOrOutlined = (button) => {
      const style = getComputedStyle(button);
      const sides = ["Top", "Right", "Bottom", "Left"];
      return (
        isShown(style.backgroundColor) ||
        (sides.every(
          (side) => parseFloat(style.getPropertyValue(`border-${side.toLowerCase()}-width`)) > 0,
        ) &&
          isShown(style.borderTopColor))
      );
    };

    /**
     * Whether a button's words take one line, unlike a date's day over its number.
     * @param {Element} button
     */
    const isOneLine = (button) => {
      const words = document.createRange();
      words.selectNodeContents(button);
      const tops = [...words.getClientRects()]
        .filter((rect) => rect.height > 0)
        .map((rect) => Math.round(rect.top));
      return new Set(tops).size <= 1;
    };

    /** @param {Element} button */
    const findWords = (button) =>
      /** @type {Text | null} */ (
        document
          .createTreeWalker(button, NodeFilter.SHOW_TEXT, (node) =>
            node.textContent?.trim() && node.parentElement?.checkVisibility()
              ? NodeFilter.FILTER_ACCEPT
              : NodeFilter.FILTER_SKIP,
          )
          .nextNode()
      );

    /** @param {string} height */
    const createProbe = (height) => {
      const probe = document.createElement("span");
      probe.style.cssText = `display: inline-block; width: 0; height: ${height}`;
      return probe;
    };

    /**
     * Sets two probes inline after the words, sharing a span with them, since in a flex or grid
     * each would be an item of its own: one with no height, whose top is on the words' baseline,
     * and one 1cap tall, the capitals' height, which text-box trims the words to.
     * @param {{ button: Element, words: Text }} found
     */
    const probeWords = ({ button, words }) => {
      const line = document.createElement("span");
      const baselineProbe = createProbe("0");
      const capitalsProbe = createProbe("1cap");
      words.replaceWith(line);
      line.append(words, baselineProbe, capitalsProbe);
      return { button, words, line, baselineProbe, capitalsProbe };
    };

    /** @param {ReturnType<typeof probeWords>} probed */
    const measureButton = ({ button, baselineProbe, capitalsProbe }) => {
      const style = getComputedStyle(button);
      const box = button.getBoundingClientRect();
      const baseline = baselineProbe.getBoundingClientRect().top;
      const capitals = capitalsProbe.getBoundingClientRect().height;
      const insideMiddle =
        (box.top +
          parseFloat(style.borderTopWidth) +
          box.bottom -
          parseFloat(style.borderBottomWidth)) /
        2;
      return { button, offMiddle: baseline - capitals / 2 - insideMiddle };
    };

    // Every probe goes in before any is read, so the page lays out once rather than once a button.
    const probed = [...document.querySelectorAll("button, label, a[href]")]
      .filter((button) => !button.matches(checkedElsewhere) && button.checkVisibility())
      .filter(isFilledOrOutlined)
      .filter(isOneLine)
      .map((button) => ({ button, words: findWords(button) }))
      .filter((found) => found.words !== null)
      .map((found) => probeWords(/** @type {{ button: Element, words: Text }} */ (found)));
    const measured = probed.map(measureButton);
    for (const { words, line } of probed) line.replaceWith(words);

    return measured
      .filter(({ offMiddle }) => Math.abs(offMiddle) > MOST_OFF_PX)
      .map(
        ({ button, offMiddle }) =>
          `${button.getAttribute("class")} "${button.textContent?.trim()}": capitals ${round(offMiddle)}px off its middle`,
      );
  }, CHECKED_ELSEWHERE);
