import { test } from "node:test";
import assert from "node:assert/strict";
import { listVideoServers } from "../shared/page/clip-servers.js";

test("each server a game's clips play from is connected to once, by its scheme, host, and port", () => {
  assert.deepEqual(
    listVideoServers([
      "https://cuts.video.test/a/1.mp4",
      "https://cuts.video.test/b/2.mp4?token=x",
      "https://media.video.test:8443/3.mp4",
      "https://cuts.video.test/c/4.mp4",
    ]),
    ["https://cuts.video.test", "https://media.video.test:8443"],
  );
});
