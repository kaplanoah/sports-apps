// The cards the Updates box shows in place of its updates while a fan moves to a new Home Screen
// app (page-move.js): at the app's old address, one that sends the fan on to the new one; in an
// iPhone's app added while the page drew under the status bar, which iOS now blurs there whatever
// the page does, one that offers to add the site again; and on the new app's first open, one that
// asks to turn notifications back on, which a new app has to ask for again. Each goes for good
// once the fan answers it or taps its X.

/* global forgetNotificationsAsk, isMovingToPageHost, isNotificationsAskKept, isOldAddress,
   requestPageMove, requestReAdd -- from page-move.js */
/* global addSafariScheme -- from pick-theme.js */

import { isIos, isOnHomeScreen } from "./device.js";
import { renderDismissButton } from "./dismiss-button.js";
import { html } from "./html.js";
import { readStoredText, storeText } from "./local-storage.js";
import { canPush, hasNotificationsSubscription, turnOnNotifications } from "./notifications.js";

/** @typedef {"move" | "reAdd" | "notifications"} MoveCard */

export const MOVE_TITLE = "New icon and link";
export const MOVE_TEXT =
  "The app has a new icon (took me embarrassingly long to notice the WNBA ball is always orange and white) and a simpler link. Please add the new site to your home screen.";
export const MOVE_BUTTON = "Use new site";
export const RE_ADD_TITLE = "Fix the blur along the top of the page";
export const RE_ADD_TEXT =
  "A recent iOS update changed how Home Screen apps draw the top of the screen. Unfortunately, the only way to apply a fix is to reinstall the app. Please reinstall. You'll keep all your settings.";
export const RE_ADD_BUTTON = "Reinstall";
export const NOTIFICATIONS_TITLE = "Keep notifications on?";
/** @param {boolean} isOnIos */
export const writeNotificationsText = (isOnIos) =>
  `You had notifications turned on in the old app. ${isOnIos ? "Apple requires" : "Your phone requires"} approving notifications again for a new app. You can always configure notifications in settings.`;
export const LEAVE_OFF_BUTTON = "Leave off";
export const TURN_ON_BUTTON = "Turn on";

const DISMISSED_KEYS = { move: "moveCardDismissed", reAdd: "reAddCardDismissed" };

/** @type {Set<keyof typeof DISMISSED_KEYS>} */
const dismissedInMemory = new Set();

/** @param {keyof typeof DISMISSED_KEYS} card */
const isCardDismissed = (card) =>
  dismissedInMemory.has(card) || readStoredText(DISMISSED_KEYS[card]) !== null;

/** @param {keyof typeof DISMISSED_KEYS} card */
function keepCardDismissed(card) {
  dismissedInMemory.add(card);
  storeText(DISMISSED_KEYS[card], "dismissed");
}

/**
 * Which card the box shows in place of its updates, if any.
 * @param {{ isMoving: boolean, isOldAddress: boolean, isCardDismissed: boolean,
 *   isAskKept: boolean, canAsk: boolean, isBlurredUnderStatusBar: boolean,
 *   isReAddDismissed: boolean }} state
 * @returns {MoveCard | null}
 */
export function chooseMoveCard({
  isMoving,
  isOldAddress,
  isCardDismissed,
  isAskKept,
  canAsk,
  isBlurredUnderStatusBar,
  isReAddDismissed,
}) {
  if (isMoving && isOldAddress) return isCardDismissed ? null : "move";
  if (isAskKept && canAsk) return "notifications";
  return isBlurredUnderStatusBar && !isReAddDismissed ? "reAdd" : null;
}

// Only a phone that hasn't answered the new site's ask yet can be asked.
const canAskForNotifications = () => canPush() && Notification.permission === "default";

// status-bar.css names how far down the page draws under the status bar.
const readStatusBarInset = () =>
  parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--status-bar-inset")) ||
  0;

const isBlurredUnderStatusBar = () => isIos() && isOnHomeScreen() && readStatusBarInset() > 0;

/** The card this page shows in place of the box's updates, if any. */
export const chooseShownMoveCard = () =>
  chooseMoveCard({
    isMoving: isMovingToPageHost(),
    isOldAddress: isOldAddress(location.href),
    isCardDismissed: isCardDismissed("move"),
    isAskKept: isNotificationsAskKept(),
    canAsk: canAskForNotifications(),
    isBlurredUnderStatusBar: isBlurredUnderStatusBar(),
    isReAddDismissed: isCardDismissed("reAdd"),
  });

/**
 * @param {string} title
 * @param {string} text
 */
const renderCopy = (title, text) =>
  html`<span class="move-card-copy">
    <span class="move-card-title">${title}</span>
    <span class="move-card-text">${text}</span>
  </span>`;

/**
 * A card that asks the fan to add the site to the Home Screen, with the theme's icon.
 * @param {{ title: string, text: string, button: string, buttonId: string, dismissId: string,
 *   dismissLabel: string }} card
 */
const renderAddCard = ({ title, text, button, buttonId, dismissId, dismissLabel }) =>
  html`<div class="move-card-row">
      <span class="appearance-icon appearance-icon-light theme-shown-icon move-card-icon" aria-hidden="true"></span>
      ${renderCopy(title, text)}
      ${renderDismissButton({ id: dismissId, label: dismissLabel })}
    </div>
    <div class="move-card-actions">
      <button type="button" class="accent-button move-card-button" id="${buttonId}">${button}</button>
    </div>`;

/**
 * @param {MoveCard} card
 * @param {boolean} [isOnIos]
 */
export function renderMoveCard(card, isOnIos = isIos()) {
  if (card === "move")
    return renderAddCard({
      title: MOVE_TITLE,
      text: MOVE_TEXT,
      button: MOVE_BUTTON,
      buttonId: "useNewSite",
      dismissId: "dismissMoveCard",
      dismissLabel: "Dismiss the new site",
    });
  if (card === "reAdd")
    return renderAddCard({
      title: RE_ADD_TITLE,
      text: RE_ADD_TEXT,
      button: RE_ADD_BUTTON,
      buttonId: "reAddSite",
      dismissId: "dismissReAddCard",
      dismissLabel: "Dismiss reinstalling the app",
    });
  return html`<div class="move-card-row">
      ${renderCopy(NOTIFICATIONS_TITLE, writeNotificationsText(isOnIos))}
      ${renderDismissButton({ id: "dismissNotificationsAsk", label: "Dismiss notifications" })}
    </div>
    <div class="move-card-actions">
      <button type="button" class="accent-button move-card-button move-card-button-outlined" id="leaveNotificationsOff">${LEAVE_OFF_BUTTON}</button>
      <button type="button" class="accent-button move-card-button" id="turnNotificationsOn">${TURN_ON_BUTTON}</button>
    </div>`;
}

// A Home Screen app hands the address to Safari, which is where a site is added.
/** @param {URL} address */
const openInSafari = (address) =>
  location.assign(isOnHomeScreen() && isIos() ? addSafariScheme(address.href) : address.href);

async function openNewSite() {
  const address = await requestPageMove({
    notifications: await hasNotificationsSubscription(),
    fromApp: isOnHomeScreen(),
  });
  if (address) openInSafari(address);
}

async function openReAdd() {
  openInSafari(await requestReAdd({ notifications: await hasNotificationsSubscription() }));
}

/**
 * Answers a tap on a card's button.
 * @param {Element} target
 * @returns {boolean} whether the card goes, so the box draws again
 */
export function answerMoveCard(target) {
  if (target.closest("#useNewSite")) {
    openNewSite();
    return false;
  }
  if (target.closest("#reAddSite")) {
    openReAdd();
    return false;
  }
  if (target.closest("#dismissMoveCard")) {
    keepCardDismissed("move");
    return true;
  }
  if (target.closest("#dismissReAddCard")) {
    keepCardDismissed("reAdd");
    return true;
  }
  if (target.closest("#turnNotificationsOn")) turnOnNotifications();
  else if (!target.closest("#leaveNotificationsOff, #dismissNotificationsAsk")) return false;
  forgetNotificationsAsk();
  return true;
}
