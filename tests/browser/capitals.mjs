import { CLEAR_COLOR } from "./clear-color.mjs";

/** How far, in px, words' capitals or baseline may sit off where a check wants them. */
const MOST_OFF_PX = 0.1;

/** @param {number} px */
export const isOff = (px) => Math.abs(px) > MOST_OFF_PX;

/** @param {number} px */
export const roundPx = (px) => Math.round(px * 100) / 100;

/** @param {number} offMiddle */
export const describeOffMiddle = (offMiddle) => `capitals ${roundPx(offMiddle)}px off its middle`;

/**
 * @typedef {object} Capitals Where the capitals of an element's first shown words are drawn.
 * @property {string} words
 * @property {number} top From the top of the viewport.
 * @property {number} middle
 * @property {number} bottom The baseline of their first word.
 * @property {number} offMiddle How far their middle sits below the middle of the room inside the
 *   element's borders.
 * @property {number} baselineFromTop How far their baseline sits below the element's top.
 */

/**
 * @typedef {object} Words
 * @property {string} name The element's class and words, to name it in a failure.
 * @property {number} lines How many lines its text is drawn on, leaving out icons and other boxes
 *   beside it.
 * @property {boolean} isBoxed Whether it is filled or outlined on every side, as a button is,
 *   rather than words alone.
 * @property {Capitals | null} capitals Null where it shows no words.
 */

/**
 * Runs in the page, once its fonts have loaded, so every element is measured in the same layout.
 * @param {Element[]} elements
 * @param {string} clearColor
 * @returns {Promise<Words[]>}
 */
async function findWords(elements, clearColor) {
  await document.fonts.ready;

  /** @param {string} color */
  const isShown = (color) => !new RegExp(clearColor).test(color);

  /** @param {Element} element */
  const isBoxed = (element) => {
    const style = getComputedStyle(element);
    const sides = ["top", "right", "bottom", "left"];
    return (
      isShown(style.backgroundColor) ||
      (sides.every((side) => parseFloat(style.getPropertyValue(`border-${side}-width`)) > 0) &&
        isShown(style.borderTopColor))
    );
  };

  /** @param {Element} element */
  const countLines = (element) => {
    const texts = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    const lineTops = new Set();
    for (let text = texts.nextNode(); text; text = texts.nextNode()) {
      const range = document.createRange();
      range.selectNodeContents(text);
      for (const rect of range.getClientRects())
        if (rect.width > 0) lineTops.add(Math.round(rect.top));
    }
    return lineTops.size;
  };

  /** @param {Element} element */
  const findShownWords = (element) =>
    /** @type {Text | null} */ (
      document
        .createTreeWalker(element, NodeFilter.SHOW_TEXT, (node) =>
          node.textContent?.trim() && node.parentElement?.checkVisibility()
            ? NodeFilter.FILTER_ACCEPT
            : NodeFilter.FILTER_SKIP,
        )
        .nextNode()
    );

  const context = /** @type {CanvasRenderingContext2D} */ (
    document.createElement("canvas").getContext("2d")
  );
  /** @param {Element} line */
  const measureCapitalHeight = (line) => {
    const style = getComputedStyle(line);
    // Measured large and scaled down, since a canvas rounds its text's bounds to whole pixels.
    context.font = `${style.fontWeight} 1000px ${style.fontFamily}`;
    return (context.measureText("H").actualBoundingBoxAscent * parseFloat(style.fontSize)) / 1000;
  };

  /**
   * Sets the words in one span, so a flex or grid keeps them one item, with a box of no height
   * before their first word, whose top is on that word's baseline. The box and the word share a
   * span that doesn't wrap, since a line can break on either side of an inline block.
   * @param {Element} element
   */
  const probeWords = (element) => {
    const words = findShownWords(element);
    if (!words) return null;
    const [, space, firstWord, rest] = /** @type {RegExpMatchArray} */ (
      words.data.match(/^(\s*)(\S+)([\s\S]*)$/)
    );
    const line = document.createElement("span");
    const firstWordLine = document.createElement("span");
    const probe = document.createElement("span");
    probe.style.cssText = "display: inline-block; width: 0; height: 0";
    firstWordLine.style.whiteSpace = "nowrap";
    firstWordLine.append(probe, firstWord);
    line.append(space, firstWordLine, rest);
    words.replaceWith(line);
    return { element, words, line, probe };
  };

  /** @param {NonNullable<ReturnType<typeof probeWords>>} probed */
  const readCapitals = ({ element, words, line, probe }) => {
    const style = getComputedStyle(element);
    const box = element.getBoundingClientRect();
    const bottom = probe.getBoundingClientRect().top;
    const height = measureCapitalHeight(line);
    const insideMiddle =
      (box.top +
        parseFloat(style.borderTopWidth) +
        box.bottom -
        parseFloat(style.borderBottomWidth)) /
      2;
    return {
      words: words.textContent?.trim() ?? "",
      top: bottom - height,
      middle: bottom - height / 2,
      bottom,
      offMiddle: bottom - height / 2 - insideMiddle,
      baselineFromTop: bottom - box.top,
    };
  };

  const shapes = elements.map((element) => ({
    name: `${element.getAttribute("class")} "${element.textContent?.trim() ?? ""}"`,
    lines: countLines(element),
    isBoxed: isBoxed(element),
  }));
  // Every probe goes in before any is read, so the page lays out once rather than once an element.
  const probed = elements.map(probeWords);
  const capitals = probed.map((each) => each && readCapitals(each));
  for (const each of probed) each?.line.replaceWith(each.words);
  return shapes.map((shape, index) => ({ ...shape, capitals: capitals[index] }));
}

/**
 * The lines, box, and capitals of each element `locator` finds, all measured at once.
 * @param {import("@playwright/test").Locator} locator
 */
export const measureWords = (locator) => locator.evaluateAll(findWords, CLEAR_COLOR);

/**
 * Where the capitals of the first shown words in the one element `locator` finds are drawn.
 * @param {import("@playwright/test").Locator} locator
 * @returns {Promise<Capitals>}
 */
export const readCapitals = async (locator) => {
  await locator.waitFor();
  const [{ name, capitals }] = await measureWords(locator);
  if (!capitals) throw new Error(`${name} shows no words`);
  return capitals;
};

/**
 * How many lines the text in each element `locator` finds is drawn on.
 * @param {import("@playwright/test").Locator} locator
 */
export const countTextLines = async (locator) =>
  (await measureWords(locator)).map((words) => words.lines);
