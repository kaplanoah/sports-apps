/** How far, in px, words' capitals or baseline may sit off where a check wants them. */
const MOST_OFF_PX = 0.1;

/** @param {number} px */
export const isOff = (px) => Math.abs(px) > MOST_OFF_PX;

/** @param {number} px */
export const roundPx = (px) => Math.round(px * 100) / 100;

/** @param {number} offMiddle */
export const describeOffMiddle = (offMiddle) => `capitals ${roundPx(offMiddle)}px off its middle`;

/**
 * @typedef {object} Capitals
 * @property {string} name The element's class and words, to name it in a failure.
 * @property {string} words
 * @property {number} offMiddle How far the words' capitals' middle sits below the middle of the
 *   room inside the element's borders.
 * @property {number} baselineFromTop How far the words' baseline sits below the element's top.
 */

/**
 * Where the first words of each element `locator` finds are drawn, or null for an element not
 * shown or with no words.
 * @param {import("@playwright/test").Locator} locator
 * @returns {Promise<(Capitals | null)[]>}
 */
export const measureCapitals = (locator) =>
  locator.evaluateAll(async (elements) => {
    await document.fonts.ready;

    /** @param {Element} element */
    const findWords = (element) =>
      /** @type {Text | null} */ (
        document
          .createTreeWalker(element, NodeFilter.SHOW_TEXT, (node) =>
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
     * @param {Element} element
     */
    const probeWords = (element) => {
      const words = element.checkVisibility() ? findWords(element) : null;
      if (!words) return null;
      const line = document.createElement("span");
      const baselineProbe = createProbe("0");
      const capitalsProbe = createProbe("1cap");
      words.replaceWith(line);
      line.append(words, baselineProbe, capitalsProbe);
      return { element, words, line, baselineProbe, capitalsProbe };
    };

    /** @param {NonNullable<ReturnType<typeof probeWords>>} probed */
    const measureWords = ({ element, words, baselineProbe, capitalsProbe }) => {
      const style = getComputedStyle(element);
      const box = element.getBoundingClientRect();
      const baseline = baselineProbe.getBoundingClientRect().top;
      const capitals = capitalsProbe.getBoundingClientRect().height;
      const insideMiddle =
        (box.top +
          parseFloat(style.borderTopWidth) +
          box.bottom -
          parseFloat(style.borderBottomWidth)) /
        2;
      const text = element.textContent?.trim() ?? "";
      return {
        name: `${element.getAttribute("class")} "${text}"`,
        words: words.textContent?.trim() ?? "",
        offMiddle: baseline - capitals / 2 - insideMiddle,
        baselineFromTop: baseline - box.top,
      };
    };

    // Every probe goes in before any is read, so the page lays out once rather than once an element.
    const probed = elements.map(probeWords);
    const measured = probed.map((each) => each && measureWords(each));
    for (const each of probed) each?.line.replaceWith(each.words);
    return measured;
  });
