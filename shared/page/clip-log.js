// Where the wait goes between a tap on a clip and its player: each touch and click on a clip, how
// long after its press the clip opened, and how long after it opened its video started loading,
// had its first frame, and played.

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

/** @type {{ button: Element, at: number } | null} */
let press = null;
let stopTiming = () => {};

/** @param {number} ms */
const formatMs = (ms) => `${Math.round(ms)}ms`;

/**
 * @param {number | null} msSincePress null for a clip opened with no press, as from a keyboard
 * @returns {string}
 */
export const describeOpen = (msSincePress) =>
  msSincePress === null ? "Opened" : `Opened ${formatMs(msSincePress)} after the press`;

/**
 * @param {string} type the video's event
 * @param {number} msSinceOpen
 * @returns {string}
 */
export const describeVideoStep = (type, msSinceOpen) =>
  `${VIDEO_STEPS[type]} ${formatMs(msSinceOpen)} after opening`;

/** @param {Element} button */
export function noteClipPress(button) {
  press = { button, at: performance.now() };
}

/**
 * @param {Element} button
 * @param {number} openedAt
 */
function readMsSincePress(button, openedAt) {
  const msSincePress = press?.button === button ? openedAt - press.at : null;
  press = null;
  return msSincePress;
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
  const msSincePress = readMsSincePress(button, openedAt);
  if (!clipLog.isLogging()) return;
  clipLog.noteStep(describeOpen(msSincePress));
  const controller = new AbortController();
  stopTiming = () => controller.abort();
  for (const type of Object.keys(VIDEO_STEPS))
    video.addEventListener(
      type,
      () => clipLog.noteStep(describeVideoStep(type, performance.now() - openedAt)),
      { once: true, signal: controller.signal },
    );
}
