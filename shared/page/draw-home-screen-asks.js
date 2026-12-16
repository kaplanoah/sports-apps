// The page's asks to be added to the Home Screen, which only a phone's or tablet's browser shows:
// the welcome over the whole screen that it opens on, until the viewer adds the page or goes on in
// the browser, which keeps it closed on that device, and the box at the top of settings, which
// keeps the steps. The welcome's numbered steps pick the theme the Home Screen icon takes and say
// how to add the page there. Modules run only once all of them have loaded, so a welcome they drew
// would arrive over a page already painted. This plain script loads in the head, and the page calls
// drawHomeScreenAsks() right after its settings, before anything is painted, and it answers the
// welcome's own taps from then on, so they work while the modules still load. home-screen.js runs
// Chrome's Install in both, and slides the welcome closed as settings closes. While a move from
// the Home Screen app is being finished (page-move.js), the welcome's steps finish it instead: pick
// the new app's icon, add it, and delete the old one, as they do for a Home Screen app adding its
// own site again. It opens until it's closed, even where the welcome was closed before, and closing
// it draws the welcome's own steps again, for settings.

/* global isOnHomeScreen, WELCOME_CLOSED_KEY -- from pick-theme.js */
/* global checkPickedChoice, keepPickedAppearance, readPickedAppearance -- from pick-theme.js */
/* global forgetPageMove, isMovingToPageHost, isOldAddress, keepPageMoveIcon, readPageMove,
   readPageMoveIcon -- from page-move.js */
/* global readStored -- from open-last-tab.js */

const TIP_TITLE = "Use this site like an app";
const BENEFIT = "It'll open full screen, without the browser's bars";

// The browser's own Share and menu buttons, copied so people find them.
const SHARE_GLYPH = `<svg
  class="share-glyph"
  viewBox="0 0 24 24"
  fill="none"
  stroke="currentColor"
  stroke-width="1.5"
  stroke-linecap="round"
  stroke-linejoin="round"
  aria-hidden="true"
>
  <path d="M8.75 9.25H7.25a3 3 0 0 0-3 3v7a3 3 0 0 0 3 3h9.5a3 3 0 0 0 3-3v-7a3 3 0 0 0-3-3h-1.5" />
  <path d="M12 15.25V2.5M8.5 6 12 2.5 15.5 6" />
</svg>`;
const MENU_GLYPH = `<svg class="menu-glyph" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
  <circle cx="12" cy="5" r="2" />
  <circle cx="12" cy="12" r="2" />
  <circle cx="12" cy="19" r="2" />
</svg>`;

// The same tests of the device as device.js makes for the page's modules, with pick-theme.js's of
// the Home Screen. An iPad says it's a Mac, so its touch screen gives it away.
const isIosDevice = () =>
  /iPhone|iPad|iPod/.test(navigator.userAgent) ||
  (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
const isBrowserOnTouchDevice = () =>
  matchMedia("(hover: none) and (pointer: coarse)").matches && !isOnHomeScreen();

function keepWelcomeClosed() {
  try {
    localStorage.setItem(WELCOME_CLOSED_KEY, "closed");
  } catch {
    /* the welcome opens again on the next visit */
  }
}

/**
 * The page's own markup, which this script writes before html.js can load.
 * @param {string} markup
 */
const parseMarkup = (markup) =>
  [...new DOMParser().parseFromString(markup, "text/html").body.childNodes].map((node) =>
    document.importNode(node, true),
  );

/** @param {boolean} isOnIos */
const listBrowserSteps = (isOnIos) =>
  isOnIos
    ? [`Tap ${SHARE_GLYPH} Share`, "Tap Add to Home Screen"]
    : [`Tap ${MENU_GLYPH} Menu`, "Tap Add to Home screen"];

/** @param {boolean} isOnIos */
const writeDeleteNote = (isOnIos) =>
  isOnIos ? "Press and hold, then tap Delete Bookmark" : "Press and hold, then remove it";

/** @param {boolean} isOnIos */
const writeTipSteps = (isOnIos) =>
  isOnIos
    ? `Tap ${SHARE_GLYPH} <b>Share</b> then <b>Add to Home Screen</b>. ${BENEFIT}.`
    : `Tap ${MENU_GLYPH} <b>Menu</b> then <b>Add to Home screen</b>. ${BENEFIT}.`;

const isFinishingMove = () => readPageMove() !== null;

const isReAdding = () => readPageMove()?.reAdd === true;

/** @param {string} name */
function copyChoices(name) {
  const choices = /** @type {HTMLElement} */ (
    document.querySelector(".appearance-row .appearance-choices").cloneNode(true)
  );
  choices.setAttribute("aria-labelledby", "welcomePickTitle");
  for (const input of choices.querySelectorAll("input")) input.name = name;
  return choices;
}

// The appearance choices settings shows, as the welcome's first step, kept apart from them.
function copyThemeChoices() {
  const choices = copyChoices("welcomeAppearance");
  checkPickedChoice(choices.querySelectorAll("input"), readPickedAppearance());
  return choices;
}

// An icon is one look or the other, so a move offers the app's two looks without System.
function copyIconChoices() {
  const choices = copyChoices("welcomeIcon");
  choices.querySelector('input[value="auto"]').closest("label").remove();
  checkPickedChoice(choices.querySelectorAll("input"), readPageMoveIcon());
  return choices;
}

/** @param {string} appName */
function writeTitle(appName) {
  if (isReAdding()) return `Reinstall ${appName}`;
  return isFinishingMove() ? `Finish moving ${appName}` : `Add ${appName} to your home screen`;
}

// A move's old app has its own name, so it goes once the new one is added. A re-add's would have
// the new one's name, and its icon too where the fan keeps their look, so it goes first, before
// the two could be mixed up.
/**
 * @param {boolean} isOnIos
 * @param {string} appName
 */
function writeMoveSteps(isOnIos, appName) {
  const [shareStep, addStep] = listBrowserSteps(isOnIos);
  const addSteps = `<li><span class="welcome-step">${shareStep}</span></li>
    <li><span class="welcome-step">${addStep}</span></li>`;
  /** @param {string} oldApp */
  const writeDeleteStep = (oldApp) => `<li>
      <span class="welcome-step">Delete the ${oldApp}</span>
      <span class="welcome-note">${writeDeleteNote(isOnIos)}</span>
    </li>`;
  const laterSteps = isReAdding()
    ? [writeDeleteStep(`old ${appName} app`), addSteps]
    : [addSteps, writeDeleteStep(`old ${appName} Site`)];
  return `<li>
      <span class="welcome-step" id="welcomePickTitle">Pick your icon</span>
      <span class="welcome-note">You can change your theme later in Settings</span>
      <span class="welcome-step-body"></span>
    </li>
    ${laterSteps.join("")}`;
}

/**
 * @param {boolean} isOnIos
 * @param {string} appName
 */
function writeSteps(isOnIos, appName) {
  if (isFinishingMove()) return writeMoveSteps(isOnIos, appName);
  const [shareStep, addStep] = listBrowserSteps(isOnIos);
  return `<li>
      <span class="welcome-step" id="welcomePickTitle">Pick your theme</span>
      <span class="welcome-note">You can change it later in Settings</span>
      <span class="welcome-step-body"></span>
    </li>
    <li data-ask="browser"><span class="welcome-step">${shareStep}</span></li>
    <li data-ask="browser"><span class="welcome-step">${addStep}</span></li>
    <li data-ask="install" hidden>
      <span class="welcome-step">Tap to install</span>
      <span class="welcome-step-body">
        <button type="button" class="open-button" data-install>Install</button>
      </span>
    </li>`;
}

/** @param {boolean} isOnIos */
function drawWelcome(isOnIos) {
  const welcome = /** @type {HTMLDialogElement} */ (document.getElementById("homeScreenWelcome"));
  const appName = document
    .querySelector('meta[name="apple-mobile-web-app-title"]')
    .getAttribute("content");
  welcome.replaceChildren(
    ...parseMarkup(`<button type="button" class="welcome-close">
        <!-- Phosphor's caret-down, at its Light weight. -->
        <svg viewBox="0 0 256 256" fill="currentColor" aria-hidden="true">
          <path
            d="M212.24,100.24l-80,80a6,6,0,0,1-8.48,0l-80-80a6,6,0,0,1,8.48-8.48L128,167.51l75.76-75.75a6,6,0,0,1,8.48,8.48Z"
          />
        </svg>
        <span class="sheet-close-label">Close</span>
      </button>
      <h1 class="gate-title welcome-title" id="welcomeTitle"></h1>
      <ol class="welcome-steps">${writeSteps(isOnIos, appName)}</ol>
      <button type="button" class="welcome-continue">Continue in browser</button>`),
  );
  welcome.querySelector(".welcome-title").textContent = writeTitle(appName);
  welcome
    .querySelector(".welcome-step-body")
    .append(isFinishingMove() ? copyIconChoices() : copyThemeChoices());
  return welcome;
}

/** @param {HTMLInputElement} choice */
function keepWelcomeChoice(choice) {
  if (choice.name === "welcomeIcon")
    keepPageMoveIcon(/** @type {"light" | "dark"} */ (choice.value));
  else keepPickedAppearance(choice.value);
}

/** @param {boolean} isOnIos */
function finishMove(isOnIos) {
  if (!isFinishingMove()) return;
  forgetPageMove();
  drawWelcome(isOnIos);
}

// appearance.js also shows the icons and bar that go with the theme picked, once it has loaded.
// Each listener is on the welcome itself, which keeps it as its steps are drawn again.
/**
 * @param {HTMLDialogElement} welcome
 * @param {boolean} isOnIos
 */
function wireWelcome(welcome, isOnIos) {
  welcome.addEventListener("change", (event) =>
    keepWelcomeChoice(/** @type {HTMLInputElement} */ (event.target)),
  );
  // Its buttons close it at once until home-screen.js loads and takes their clicks to close it as
  // Escape does.
  welcome.addEventListener("click", (event) => {
    if (/** @type {Element} */ (event.target).closest(".welcome-continue, .welcome-close"))
      welcome.close();
  });
  // Continue in browser, the caret, Escape, and Android's back all close it, and it stays closed.
  // It keeps that as its open attribute goes, since Chromium fires close only at the next frame,
  // after a reload begun at once has already started.
  new MutationObserver(() => {
    if (welcome.open) return;
    keepWelcomeClosed();
    finishMove(isOnIos);
  }).observe(welcome, { attributeFilter: ["open"] });
  // Opened again from settings, it rises, even when it closed before the modules arrived.
  welcome.addEventListener("close", () => welcome.removeAttribute("data-reopened"));
}

/** @param {boolean} isOnIos */
function drawTip(isOnIos) {
  const tip = /** @type {HTMLElement} */ (document.getElementById("homeScreenTip"));
  tip.replaceChildren(
    ...parseMarkup(`<span class="home-screen-icon theme-shown-icon" aria-hidden="true"></span>
      <span class="home-screen-copy">
        <span class="home-screen-title">${TIP_TITLE}</span>
        <span class="home-screen-steps" data-ask="browser">${writeTipSteps(isOnIos)}</span>
        <span class="home-screen-steps" data-ask="install" hidden>${BENEFIT}</span>
        <button type="button" class="accent-button home-screen-install" data-ask="install" data-install hidden>
          Install
        </button>
      </span>`),
  );
  tip.hidden = false;
}

// A browser at the old address leaves it before the welcome would matter.
const isWelcomeOpening = () =>
  isFinishingMove() ||
  (readStored(WELCOME_CLOSED_KEY) !== "closed" &&
    !(isMovingToPageHost() && isOldAddress(location.href)));

// A computer, or the page open from the Home Screen, asks nothing.
function drawHomeScreenAsks() {
  if (!isBrowserOnTouchDevice()) return;
  const isOnIos = isIosDevice();
  drawTip(isOnIos);
  const welcome = drawWelcome(isOnIos);
  wireWelcome(welcome, isOnIos);
  if (!isWelcomeOpening()) return;
  // It shows before the first paint, so it's already there, and doesn't rise as it does from
  // settings.
  welcome.setAttribute("data-reopened", "");
  welcome.showModal();
}
