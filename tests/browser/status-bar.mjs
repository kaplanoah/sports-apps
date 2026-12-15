// iOS blurs the top of a Home Screen app's screen unless the first fixed or held box 4px down at
// the screen's middle is more than 10px tall and spans at least 90% of the screen's width less 8px,
// in an opaque color it fills the status bar with instead (WebKit's fixedContainerEdges), whatever
// the box's pointer-events. An app added while the page drew under the status bar still does, and a
// browser draws no status bar, so the page is given that app's inset at the top before the check.

export const DRAWN_UNDER_STATUS_BAR = 62;
const TOP_POINT_DOWN = 4;

/**
 * Has the page draw `inset` down from the top under the status bar, as an app added while the page
 * asked to draw under it does, or not at all, as one added since does.
 * @param {import("@playwright/test").Page} page
 * @param {number} [inset]
 */
export async function showStatusBar(page, inset = DRAWN_UNDER_STATUS_BAR) {
  const session = await page.context().newCDPSession(page);
  await session.send("Emulation.setSafeAreaInsetsOverride", {
    insets: { top: inset, topMax: inset },
  });
}

/**
 * The first fixed or held box 4px down at the screen's middle: its name, whether it is as tall and
 * wide as iOS asks, and its background as [red, green, blue, alpha], or null when there's none.
 * @param {import("@playwright/test").Page} page
 */
const readTopBox = (page) =>
  page.evaluate((pointDown) => {
    const screenWidth = document.documentElement.clientWidth;
    const isFixedOrHeld = (/** @type {Element} */ element) =>
      ["fixed", "sticky"].includes(getComputedStyle(element).position);
    const untouchable = [...document.querySelectorAll("*")]
      .filter((element) => getComputedStyle(element).pointerEvents === "none")
      .map((element) => ({
        style: /** @type {HTMLElement} */ (element).style,
        inline: /** @type {HTMLElement} */ (element).style.pointerEvents,
      }));
    for (const { style } of untouchable) style.setProperty("pointer-events", "auto", "important");
    let box = document.elementFromPoint(screenWidth / 2, pointDown);
    for (const { style, inline } of untouchable) style.pointerEvents = inline;
    while (box && !isFixedOrHeld(box)) box = box.parentElement;
    if (!box) return null;
    const canvas = document.createElement("canvas");
    canvas.width = 1;
    canvas.height = 1;
    const context = /** @type {CanvasRenderingContext2D} */ (canvas.getContext("2d"));
    context.fillStyle = getComputedStyle(box).backgroundColor;
    context.fillRect(0, 0, 1, 1);
    const { width, height } = box.getBoundingClientRect();
    return {
      name: `${box.tagName.toLowerCase()}.${[...box.classList].join(".")}`,
      isWide: width >= 0.9 * (screenWidth - 8),
      isTall: height > 10,
      background: [...context.getImageData(0, 0, 1, 1).data],
    };
  }, TOP_POINT_DOWN);

/**
 * How far down the status bar's fill reaches (status-bar.css), as tall as the status bar where the
 * page draws under it.
 * @param {import("@playwright/test").Page} page
 */
const readFillHeight = (page) =>
  page.evaluate(() => {
    const probe = document.createElement("div");
    probe.style.height = "var(--status-bar-fill-height)";
    document.body.append(probe);
    const { height } = probe.getBoundingClientRect();
    probe.remove();
    return height;
  });

/**
 * The color the page shows at a point, as [red, green, blue].
 * @param {import("@playwright/test").Page} page
 * @param {{ x: number, y: number }} point
 */
async function readShownColor(page, point) {
  const png = await page.screenshot({ clip: { ...point, width: 1, height: 1 } });
  return page.evaluate(
    async (bytes) => {
      const image = await createImageBitmap(new Blob([new Uint8Array(bytes)]));
      const canvas = new OffscreenCanvas(1, 1);
      const context = /** @type {OffscreenCanvasRenderingContext2D} */ (canvas.getContext("2d"));
      context.drawImage(image, 0, 0);
      return [...context.getImageData(0, 0, 1, 1).data.slice(0, 3)];
    },
    [...png],
  );
}

/**
 * What keeps iOS from filling the status bar from the box at the top in the color the page shows
 * under it, or null when nothing does.
 * @param {import("@playwright/test").Page} page
 */
export async function findStatusBarProblem(page) {
  const box = await readTopBox(page);
  if (!box) return "no fixed or held box at the top";
  if (!box.isWide) return `${box.name} at the top is narrower than the screen`;
  if (!box.isTall) return `${box.name} at the top is 10px tall or less`;
  const [red, green, blue, alpha] = box.background;
  if (alpha < 255) return `${box.name} at the top lets what's under it show through`;
  const fill = `rgb(${red}, ${green}, ${blue})`;
  const [shownRed, shownGreen, shownBlue] = await readShownColor(page, {
    x: 2,
    y: Math.ceil(await readFillHeight(page)) + TOP_POINT_DOWN,
  });
  const shown = `rgb(${shownRed}, ${shownGreen}, ${shownBlue})`;
  if (fill !== shown) return `${box.name} fills the status bar in ${fill} over a page in ${shown}`;
  return null;
}

/**
 * Whether a touch at the top of the screen lands on the status bar's fill rather than the page under it.
 * @param {import("@playwright/test").Page} page
 */
export const isTopTouchTakenByFill = (page) =>
  page.evaluate((pointDown) => {
    const touched = document.elementFromPoint(document.documentElement.clientWidth / 2, pointDown);
    return Boolean(touched?.closest(".status-bar-fill"));
  }, TOP_POINT_DOWN);

/**
 * How far the bar of the season tab's pill, held, reaches up under the status bar's fill, which
 * hides that much of it.
 * @param {import("@playwright/test").Page} page
 */
export const readHeldPillUnderFill = (page) =>
  page.evaluate(() => {
    const fill = /** @type {Element} */ (document.querySelector(".status-bar-fill"));
    const pill = /** @type {Element} */ (document.getElementById("bracketStandingsPill"));
    const bar = /** @type {Element} */ (pill.closest(".pager-bar"));
    return Math.max(0, fill.getBoundingClientRect().bottom - bar.getBoundingClientRect().top);
  });
