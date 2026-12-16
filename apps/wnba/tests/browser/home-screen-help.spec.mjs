import {
  ANDROID_PHONE,
  EDGE_IPHONE,
  IPAD_AGENT,
  IPHONE,
  OLDER_IPHONE,
  WIDE_IPHONE,
  useIpad,
} from "../../../../tests/browser/devices.mjs";
import {
  checkCaretBeforeCode,
  checkCaretPlace,
  checkCaretPlaceOnTablet,
  checkHelpOpensWelcome,
  checkMenuDots,
  checkNoHelpWithoutTouch,
  checkPickKeepsWelcome,
  checkShareFirst,
  checkRiseAfterEarlyClose,
  checkWelcomeRises,
  checkWelcomeClosesOnTap,
  checkWelcomeSwipesDown,
} from "../../../../tests/browser/home-screen-help.mjs";
import { test, openApp, THEME_NAMES } from "./harness.mjs";
import { openSettings } from "./home-screen.mjs";

test.use({ contextOptions: { reducedMotion: "reduce" } });

test.describe("on an iPhone, in the browser", () => {
  test.use(IPHONE);

  test("the Notifications note says why to add the page to the home screen, ending with a ? that opens the welcome over settings, which its caret and Escape close", async ({
    page,
  }) => {
    await checkHelpOpensWelcome({ page, openApp, openSettings });
  });

  test("the welcome from the ? rises as settings does, and its caret and Continue in browser slide it down, while a first visit's is there from the start", async ({
    page,
  }) => {
    await checkWelcomeRises({ page, openApp, openSettings });
  });

  test("the welcome's Continue in browser and caret start closing it on the frame of their tap", async ({
    page,
  }) => {
    await checkWelcomeClosesOnTap({ page, openApp, openSettings });
  });

  test("a swipe down too short springs the welcome back, and a flick down closes it to settings", async ({
    page,
  }) => {
    await checkWelcomeSwipesDown({ page, openApp, openSettings });
  });

  test("in Safari, a theme picked on the welcome from the ? loads the page again still on the welcome, which stays closed once it closes", async ({
    page,
  }) => {
    await checkPickKeepsWelcome({ page, openApp, openSettings, darkLook: THEME_NAMES.dark });
  });

  test("a welcome closed before the page's code arrived rises when the ? opens it again", async ({
    page,
  }) => {
    await checkRiseAfterEarlyClose({ page, openApp, openSettings });
  });

  test("the welcome's caret from the ? sits over settings' caret, 14px over the heading", async ({
    page,
  }) => {
    await checkCaretPlace({ page, openApp, openSettings });
  });

  test("before the page's code arrives, the welcome's caret closes it for good", async ({
    page,
  }) => {
    await checkCaretBeforeCode({ page, openApp, openSettings });
  });
});

test.describe("on the widest iPhone, in the browser", () => {
  test.use(WIDE_IPHONE);

  test("the welcome's caret from the ? still sits over settings' caret, where the welcome's column has wider sides", async ({
    page,
  }) => {
    await checkCaretPlace({ page, openApp, openSettings });
  });
});

test.describe("on an iPad, in the browser", () => {
  useIpad(test);

  test("the Notifications note and its ? are the iPhone's", async ({ page }) => {
    await checkHelpOpensWelcome({ page, openApp, openSettings });
  });

  test("the welcome's caret from the ? reaches out past its words as a sheet's does, 14px over the heading", async ({
    page,
  }) => {
    await checkCaretPlaceOnTablet({ page, openApp, openSettings });
  });

  test("the steps start at Share, which an iPad's toolbar shows", async ({ page }) => {
    await checkShareFirst({ page, openApp, openSettings });
  });
});

test.describe("on an iPad with a trackpad, in the browser", () => {
  useIpad(test, { userAgent: IPAD_AGENT });

  test("the Notifications note says why to add the page to the home screen, with no ? where the welcome isn't drawn", async ({
    page,
  }) => {
    await checkNoHelpWithoutTouch({ page, openApp, openSettings });
  });
});

test.describe("on an Android phone, in the browser", () => {
  test.use(ANDROID_PHONE);

  test("the menu's dots sit as set by eye in the welcome and the settings' box", async ({
    page,
  }) => {
    await checkMenuDots({ page, openApp, openSettings });
  });
});

test.describe("on an iPhone on Safari 18, in the browser", () => {
  test.use(OLDER_IPHONE);

  test("the steps start at Share, which Safari's toolbar shows", async ({ page }) => {
    await checkShareFirst({ page, openApp, openSettings });
  });
});

test.describe("on an iPhone in Edge, in the browser", () => {
  test.use(EDGE_IPHONE);

  test("the steps start at Share, since only Safari keeps it in the menu by the address bar", async ({
    page,
  }) => {
    await checkShareFirst({ page, openApp, openSettings });
  });
});
