// What the Home Screen steps say on each kind of device, in the welcome's list, each step's icon
// named by its class, and in settings' box, for the Node tests of which a device gets and the
// browser tests of how they show.

export const SHARE_STEPS = [
  { icon: "share-glyph", step: "Tap Share" },
  { icon: "add-glyph", step: "Tap Add to Home Screen" },
];
// Safari 26 on an iPhone keeps Share in the menu at the left of its address bar.
export const MENU_STEPS = [
  { icon: "page-menu-glyph", step: "Tap the Page menu", note: "At the left of the address bar" },
  ...SHARE_STEPS,
];
export const ANDROID_STEPS = [
  { icon: "menu-glyph", step: "Tap Menu" },
  { step: "Tap Add to Home screen" },
];

export const SHARE_TIP = "Tap Share then Add to Home Screen";
export const MENU_TIP =
  "Tap the Page menu at the left of the address bar, then Share and Add to Home Screen";
export const ANDROID_TIP = "Tap Menu then Add to Home screen";
export const SAFARI_DELETE_NOTE = "Tap and hold the old app, then choose Delete Bookmark";
export const ANDROID_DELETE_NOTE = "Tap and hold the old app, then remove it";
export const HOME_SCREEN_BENEFIT = "It'll open full screen, without the browser's bars";
