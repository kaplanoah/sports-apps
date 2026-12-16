import { mock, test } from "node:test";
import assert from "node:assert/strict";
import {
  clipLog,
  describeOpen,
  describeVideoStep,
  timeClipOpen,
  watchClipPresses,
} from "../shared/page/clip-log.js";
import { useSavedStorage } from "./saved-storage.js";

useSavedStorage(new Map());

const global = /** @type {any} */ (globalThis);
global.document = { addEventListener: () => {} };
global.addEventListener = () => {};

let isOn = true;
clipLog.watchSteps(
  () => isOn,
  () => {},
);

let now = 0;
mock.method(performance, "now", () => now);

// Each event lands on the holder itself, which finds the clip the test says the pointer is over.
/** @type {Element | null} */
let clipUnderPointer = null;
const holder = /** @type {any} */ (new EventTarget());
holder.closest = () => clipUnderPointer;
watchClipPresses(holder);

/**
 * @param {string} type
 * @param {Element | null} clip
 */
function firePointer(type, clip) {
  clipUnderPointer = clip;
  holder.dispatchEvent(new Event(type));
}

/** @param {number} detail 0 for a click no pointer made */
const fireClick = (detail) => holder.dispatchEvent(Object.assign(new Event("click"), { detail }));

/**
 * A finger pressing `clip` at `pressedAt` and lifting at `liftedAt`, then its click.
 * @param {Element} clip
 * @param {number} pressedAt
 * @param {number} liftedAt
 */
function tap(clip, pressedAt, liftedAt) {
  now = pressedAt;
  firePointer("pointerdown", clip);
  now = liftedAt;
  firePointer("pointerup", clip);
  fireClick(1);
}

const readLogged = () => clipLog.readLines().map((line) => line.text);

/** @param {EventTarget} video */
const fire = (video, /** @type {string} */ type) => video.dispatchEvent(new Event(type));

const asVideo = (/** @type {EventTarget} */ video) => /** @type {HTMLVideoElement} */ (video);
const createClip = () => /** @type {Element} */ ({});

test.beforeEach(() => {
  clipLog.forgetLines();
  isOn = true;
  now = 0;
});

test("an open says how long after the tap's lift and press it came, or that it had no tap", () => {
  assert.equal(
    describeOpen({ msSinceLift: 31.6, msSincePress: 212.4 }),
    "Opened 32ms after the lift, 212ms after the press",
  );
  assert.equal(describeOpen(null), "Opened");
});

test("each of the video's steps says how long after the open it came", () => {
  assert.equal(describeVideoStep("loadstart", 31.6), "Load started 32ms after opening");
  assert.equal(describeVideoStep("loadeddata", 840), "First frame 840ms after opening");
  assert.equal(describeVideoStep("playing", 1210), "Playing 1210ms after opening");
});

test("an open logs its tap, then the video's load start, first frame, and playing, each once", () => {
  const video = new EventTarget();
  const clip = createClip();
  tap(clip, 1000, 1120);
  now = 1150;
  timeClipOpen(asVideo(video), clip);
  now = 1200;
  fire(video, "loadstart");
  now = 1900;
  fire(video, "loadeddata");
  now = 2100;
  fire(video, "playing");
  fire(video, "playing");
  assert.deepEqual(readLogged(), [
    "Opened 30ms after the lift, 150ms after the press",
    "Load started 50ms after opening",
    "First frame 750ms after opening",
    "Playing 950ms after opening",
  ]);
});

test("a tap on another clip, one already used, or one that lifted off its clip isn't the open's", () => {
  const video = new EventTarget();
  const clip = createClip();
  tap(createClip(), 0, 100);
  timeClipOpen(asVideo(video), clip);
  tap(clip, 0, 100);
  timeClipOpen(asVideo(video), clip);
  timeClipOpen(asVideo(video), clip);
  firePointer("pointerdown", clip);
  firePointer("pointerup", null);
  timeClipOpen(asVideo(video), clip);
  assert.deepEqual(readLogged(), [
    "Opened",
    "Opened 0ms after the lift, 100ms after the press",
    "Opened",
    "Opened",
  ]);
});

test("a cancelled press, or one before a click no pointer made, isn't the open's", () => {
  const video = new EventTarget();
  const clip = createClip();
  firePointer("pointerdown", clip);
  firePointer("pointercancel", clip);
  firePointer("pointerup", clip);
  timeClipOpen(asVideo(video), clip);
  firePointer("pointerdown", clip);
  firePointer("pointerup", clip);
  fireClick(0);
  timeClipOpen(asVideo(video), clip);
  assert.deepEqual(readLogged(), ["Opened", "Opened"]);
});

test("a new open stops timing the last one", () => {
  const video = new EventTarget();
  const clip = createClip();
  timeClipOpen(asVideo(video), clip);
  now = 500;
  timeClipOpen(asVideo(video), clip);
  now = 600;
  fire(video, "playing");
  assert.deepEqual(readLogged(), ["Opened", "Opened", "Playing 100ms after opening"]);
});

test("nothing is logged or timed while Diagnostics is off", () => {
  isOn = false;
  const video = new EventTarget();
  timeClipOpen(asVideo(video), createClip());
  isOn = true;
  fire(video, "playing");
  assert.deepEqual(readLogged(), []);
});
