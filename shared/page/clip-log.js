// Where the wait goes between a tap on a clip and its player: each touch and click on a clip, how
// long after the finger lifted, and after it pressed, the clip opened, and how long after it opened
// its video started loading, had its first frame, and played.

import { createStepLog } from "./step-log.js";

export const clipLog = createStepLog({
  key: "diagnosticsClips",
  title: "Clips",
  isWatched: (target) => !!target.closest(".clip-open"),
});

/** @type {Record<string, string>} */
const VIDEO_STEPS = {
  loadstart: "Load started",
  loadeddata: "First frame",
  playing: "Playing",
};

/** @typedef {{ button: Element, pressedAt: number, liftedAt: number | null }} Press */
/** @typedef {{ msSinceLift: number, msSincePress: number }} TapTimes */

/** @type {Press | null} */
let press = null;
let stopTiming = () => {};

/** @param {number} ms */
const formatMs = (ms) => `${Math.round(ms)}ms`;

/**
 * @param {TapTimes | null} tap null for a clip opened with no tap of its own, as from a keyboard
 * @returns {string}
 */
export const describeOpen = (tap) =>
  tap
    ? `Opened ${formatMs(tap.msSinceLift)} after the lift, ${formatMs(tap.msSincePress)} after the press`
    : "Opened";

/**
 * @param {string} type the video's event
 * @param {number} msSinceOpen
 * @returns {string}
 */
export const describeVideoStep = (type, msSinceOpen) =>
  `${VIDEO_STEPS[type]} ${formatMs(msSinceOpen)} after opening`;

/** @param {Event} event */
const findClip = (event) => /** @type {Element} */ (event.target).closest(".clip-open");

/** @param {Event} event */
function notePress(event) {
  const button = findClip(event);
  press = button ? { button, pressedAt: performance.now(), liftedAt: null } : null;
}

/** @param {Event} event */
function noteLift(event) {
  if (press && press.button === findClip(event)) press.liftedAt = performance.now();
}

const forgetPress = () => {
  press = null;
};

// A click no pointer made, as from a keyboard, has no tap of its own, whatever press came before.
/** @param {MouseEvent} event */
function forgetPressUnlessPointerClick(event) {
  if (!event.detail) forgetPress();
}

/**
 * Follows each press on a clip inside `holder` to its lift, so its open can say how long each was
 * before it. A press that never lifts on its clip, or is cancelled, times no open.
 * @param {HTMLElement} holder
 */
export function watchClipPresses(holder) {
  holder.addEventListener("pointerdown", notePress);
  holder.addEventListener("pointerup", noteLift);
  holder.addEventListener("pointercancel", forgetPress);
  holder.addEventListener("click", forgetPressUnlessPointerClick, { capture: true });
}

/**
 * The open's times since the tap on `button`, once each, or null where it had none.
 * @param {Element} button
 * @param {number} openedAt
 * @returns {TapTimes | null}
 */
function readTapTimes(button, openedAt) {
  const tap = press;
  press = null;
  if (tap?.button !== button || tap.liftedAt === null) return null;
  return { msSinceLift: openedAt - tap.liftedAt, msSincePress: openedAt - tap.pressedAt };
}

/**
 * Logs a clip's open from `button`, then each step of `video`'s load, once each, until the next
 * open, while Diagnostics is on. It runs before the video is handed the clip, so no step comes
 * before it listens.
 * @param {HTMLVideoElement} video
 * @param {Element} button
 */
export function timeClipOpen(video, button) {
  stopTiming();
  const openedAt = performance.now();
  const tap = readTapTimes(button, openedAt);
  if (!clipLog.isLogging()) return;
  clipLog.noteStep(describeOpen(tap));
  const controller = new AbortController();
  stopTiming = () => controller.abort();
  for (const type of Object.keys(VIDEO_STEPS))
    video.addEventListener(
      type,
      () => clipLog.noteStep(describeVideoStep(type, performance.now() - openedAt)),
      { once: true, signal: controller.signal },
    );
}
