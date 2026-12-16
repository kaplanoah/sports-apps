import { mock, test } from "node:test";
import assert from "node:assert/strict";
import {
  clipLog,
  describeOpen,
  describeVideoStep,
  noteClipPress,
  timeClipOpen,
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

const readLogged = () => clipLog.readLines().map((line) => line.text);

/** @param {EventTarget} video */
const fire = (video, /** @type {string} */ type) => video.dispatchEvent(new Event(type));

const asVideo = (/** @type {EventTarget} */ video) => /** @type {HTMLVideoElement} */ (video);
const asButton = (/** @type {object} */ button) => /** @type {Element} */ (button);

test.beforeEach(() => {
  clipLog.forgetLines();
  isOn = true;
});

test("an open says how long after its press it came, or that it had none", () => {
  assert.equal(describeOpen(212.4), "Opened 212ms after the press");
  assert.equal(describeOpen(null), "Opened");
});

test("each of the video's steps says how long after the open it came", () => {
  assert.equal(describeVideoStep("loadstart", 31.6), "Load started 32ms after opening");
  assert.equal(describeVideoStep("loadeddata", 840), "First frame 840ms after opening");
  assert.equal(describeVideoStep("playing", 1210), "Playing 1210ms after opening");
});

test("an open logs its press, then the video's load start, first frame, and playing, each once", () => {
  const video = new EventTarget();
  const button = asButton({});
  now = 1000;
  noteClipPress(button);
  now = 1150;
  timeClipOpen(asVideo(video), button);
  now = 1200;
  fire(video, "loadstart");
  now = 1900;
  fire(video, "loadeddata");
  now = 2100;
  fire(video, "playing");
  fire(video, "playing");
  assert.deepEqual(readLogged(), [
    "Opened 150ms after the press",
    "Load started 50ms after opening",
    "First frame 750ms after opening",
    "Playing 950ms after opening",
  ]);
});

test("a press on another clip, or one already used, isn't the open's", () => {
  const video = new EventTarget();
  const button = asButton({});
  noteClipPress(asButton({}));
  timeClipOpen(asVideo(video), button);
  noteClipPress(button);
  timeClipOpen(asVideo(video), button);
  timeClipOpen(asVideo(video), button);
  assert.deepEqual(readLogged(), ["Opened", "Opened 0ms after the press", "Opened"]);
});

test("a new open stops timing the last one", () => {
  const video = new EventTarget();
  const button = asButton({});
  now = 0;
  timeClipOpen(asVideo(video), button);
  now = 500;
  timeClipOpen(asVideo(video), button);
  now = 600;
  fire(video, "playing");
  assert.deepEqual(readLogged(), ["Opened", "Opened", "Playing 100ms after opening"]);
});

test("nothing is logged or timed while Diagnostics is off", () => {
  isOn = false;
  const video = new EventTarget();
  timeClipOpen(asVideo(video), asButton({}));
  isOn = true;
  fire(video, "playing");
  assert.deepEqual(readLogged(), []);
});
