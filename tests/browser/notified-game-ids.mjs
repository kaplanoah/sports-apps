import { matchPath } from "./harness.mjs";
import { holdRequests } from "./hold-requests.mjs";

/** @param {any} test @param {any} expect @param {{ openApp: Function, openSettings: Function }} app */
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

  /** @type {{ name: string, moveOn: (page: import("@playwright/test").Page) => Promise<unknown> }[]} */
  const moves = [
    { name: "opens settings", moveOn: (page) => app.openSettings(page) },
    {
      name: "leaves Games",
      moveOn: (page) => page.getByRole("tab", { name: "News", exact: true }).click(),
    },
  ];
  for (const move of moves)
    test(`a notified game the store names late stays shut once the fan ${move.name}`, async ({
      page,
    }) => {
      await app.openApp(page);
      await page.getByRole("tab", { name: "Games", exact: true }).click();
      const key = await page.locator("#seasonGames [data-game]").first().getAttribute("data-game");
      const release = await holdRequests(page, matchPath("/record-id"), {
        answer: (route) => route.fulfill({ json: { id: key.split(" ")[0] } }),
      });
      const asked = page.waitForRequest(matchPath("/record-id"));
      const url = new URL(page.url());
      url.searchParams.set("game", "777777777777");
      url.searchParams.set("season", "2026");
      await page.goto(url.href);
      await asked;
      await move.moveOn(page);
      release();
      await expect(page).not.toHaveURL(/game=/);
      await expect(page.locator("#gameSheet")).toBeHidden();
    });
}
