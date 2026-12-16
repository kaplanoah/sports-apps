import { matchPath } from "./harness.mjs";
import { holdRequests } from "./hold-requests.mjs";

/**
 * @param {any} test
 * @param {any} expect
 * @param {{ openApp: Function, openSettings: Function, openAppWithPastSeason?: Function }} app
 *   `openAppWithPastSeason`, where a notification can open a past season's game, opens the app
 *   keeping 2025 beside 2026
 */
export function testNotifiedGameIds(test, expect, app) {
  test.use({ contextOptions: { reducedMotion: "reduce" } });

  test("a notification naming a game by an ID the season doesn't show opens it under the ID the store keeps it by", async ({
    page,
  }) => {
    await app.openApp(page);
    await page.getByRole("tab", { name: "Games", exact: true }).click();
    const key = await page.locator("#seasonGames [data-game]").first().getAttribute("data-game");
    const kept = key.split(" ")[0];
    /** @type {string[]} */
    const asked = [];
    await page.route(matchPath("/record-id"), (route) => {
      asked.push(new URL(route.request().url()).search);
      return route.fulfill({ json: { id: kept } });
    });
    const url = new URL(page.url());
    url.searchParams.set("game", "777777777777");
    url.searchParams.set("season", "2026");
    await page.goto(url.href);
    await expect(page.locator("#gameSheet")).toBeVisible();
    await expect(page).not.toHaveURL(/game=/);
    expect(asked).toEqual(["?type=game&id=777777777777"]);
    await page
      .locator("#sheetDialog")
      .evaluate((dialog) => /** @type {HTMLDialogElement} */ (dialog).close());
    url.searchParams.set("game", kept);
    await page.goto(url.href);
    await expect(page.locator("#gameSheet")).toBeVisible();
    await expect(page).not.toHaveURL(/game=/);
    expect(asked).toHaveLength(1);
  });

  /**
   * Reads the first game a season's list shows, picking the current season back, so the next load
   * reads only the current season before the notification's own read.
   * @param {import("@playwright/test").Page} page
   * @param {string} season
   */
  async function readFirstGame(page, season) {
    const firstGame = page.locator("#seasonGames [data-game]").first();
    const titleYear = page.locator("#titleYear");
    if (season === "2026") return (await firstGame.getAttribute("data-game")).split(" ")[0];
    await pickSeason(page, season);
    await expect(titleYear).toHaveText(season);
    const key = await firstGame.getAttribute("data-game");
    await pickSeason(page, "2026");
    await expect(titleYear).toBeHidden();
    return key.split(" ")[0];
  }

  /** @param {import("@playwright/test").Page} page @param {string} season */
  async function pickSeason(page, season) {
    await app.openSettings(page);
    await page.locator("#seasonPicker").selectOption(season);
    await page.keyboard.press("Escape");
    await expect(page.locator("#settingsDialog")).toBeHidden();
    await page.getByRole("tab", { name: "Games", exact: true }).click();
  }

  /** @type {{ name: string, moveOn: (page: import("@playwright/test").Page) => Promise<unknown> }[]} */
  const moves = [
    { name: "opens settings", moveOn: (page) => app.openSettings(page) },
    {
      name: "leaves Games",
      moveOn: (page) => page.getByRole("tab", { name: "News", exact: true }).click(),
    },
  ];
  /**
   * @type {{
   *   name: string,
   *   openApp: Function,
   *   season: string,
   *   path: string,
   *   nameGame: (kept: string) => string,
   *   answer?: (kept: string) => (route: import("@playwright/test").Route) => Promise<void>,
   * }[]}
   */
  const lateReads = [
    // A past season's game, so the read held is the notification's, not the page's load of the current season.
    ...(app.openAppWithPastSeason
      ? [
          {
            name: "its season",
            openApp: app.openAppWithPastSeason,
            season: "2025",
            path: "/store/seasons/2025",
            nameGame: (/** @type {string} */ kept) => kept,
          },
        ]
      : []),
    {
      name: "the ID the store keeps it by",
      openApp: app.openApp,
      season: "2026",
      path: "/record-id",
      nameGame: () => "777777777777",
      answer: (kept) => (route) => route.fulfill({ json: { id: kept } }),
    },
  ];
  for (const read of lateReads)
    for (const move of moves)
      test(`a notified game stays shut once the fan ${move.name} while the page reads ${read.name}`, async ({
        page,
      }) => {
        await read.openApp(page);
        await page.getByRole("tab", { name: "Games", exact: true }).click();
        const kept = await readFirstGame(page, read.season);
        const release = await holdRequests(page, matchPath(read.path), {
          times: 1,
          answer: read.answer?.(kept),
        });
        const asked = page.waitForRequest(matchPath(read.path));
        const url = new URL(page.url());
        url.searchParams.set("game", read.nameGame(kept));
        url.searchParams.set("season", read.season);
        await page.goto(url.href);
        await asked;
        await move.moveOn(page);
        release();
        await expect(page).not.toHaveURL(/game=/);
        await expect(page.locator("#gameSheet")).toBeHidden();
      });
}
