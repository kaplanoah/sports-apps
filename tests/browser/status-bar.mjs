// iOS blurs the top of a Home Screen app's screen, under its status bar, unless the first fixed or
// held box 4px down at the screen's middle spans at least 90% of its width less 8px, in an opaque
// color it fills the status bar with instead (WebKit's fixedContainerEdges), whatever the box's
// pointer-events. A browser draws no status bar, so the page is given a phone's inset at the top
// before the check.

const PHONE_STATUS_BAR_HEIGHT = 62;
const TOP_POINT_DOWN = 4;

/** @param {import("@playwright/test").Page} page */
export async function showStatusBar(page) {
  const session = await page.context().newCDPSession(page);
  await session.send("Emulation.setSafeAreaInsetsOverride", {
    insets: { top: PHONE_STATUS_BAR_HEIGHT, topMax: PHONE_STATUS_BAR_HEIGHT },
  });
}

/**
 * The first fixed or held box 4px down at the screen's middle: its name, whether it spans the
 * screen as iOS asks, and its background as [red, green, blue, alpha], or null when there's none.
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
    return {
      name: `${box.tagName.toLowerCase()}.${[...box.classList].join(".")}`,
      isWide: box.getBoundingClientRect().width >= 0.9 * (screenWidth - 8),
      background: [...context.getImageData(0, 0, 1, 1).data],
    };
  }, TOP_POINT_DOWN);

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
  const [red, green, blue, alpha] = box.background;
  if (alpha < 255) return `${box.name} at the top lets what's under it show through`;
  const fill = `rgb(${red}, ${green}, ${blue})`;
  const [shownRed, shownGreen, shownBlue] = await readShownColor(page, {
    x: 2,
    y: PHONE_STATUS_BAR_HEIGHT + 4,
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
