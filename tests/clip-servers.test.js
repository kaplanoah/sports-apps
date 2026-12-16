import { test } from "node:test";
import assert from "node:assert/strict";
import { listVideoServers, preconnectVideoServers } from "../shared/page/clip-servers.js";

/** A page's head, holding the elements put in it, in order. */
function stubDocument() {
  /** @type {{ rel?: string, href?: string, remove: () => void }[]} */
  let children = [];
  const head = {
    children: () => children,
    /** @param {(typeof children)[number]} element */
    append: (element) => children.push(element),
  };
  /** @type {any} */ (globalThis).document = {
    head,
    createElement: () => {
      const element = {
        remove: () => {
          children = children.filter((child) => child !== element);
        },
      };
      return element;
    },
  };
  return head;
}

test("each server a game's clips play from is connected to once, by its scheme, host, and port, and an address that isn't one to none", () => {
  assert.deepEqual(
    listVideoServers([
      "https://cuts.video.test/a/1.mp4",
      "https://cuts.video.test/b/2.mp4?token=x",
      "https://media.video.test:8443/3.mp4",
      "https://cuts.video.test/c/4.mp4",
      "https://",
      "https://cuts video.test/5.mp4",
    ]),
    ["https://cuts.video.test", "https://media.video.test:8443"],
  );
});

test("each game's Highlights put a new link in for a server another game's already had, never a second one", () => {
  const head = stubDocument();

  preconnectVideoServers(["https://cuts.video.test/a/1.mp4"]);
  const [first] = head.children();
  preconnectVideoServers(["https://cuts.video.test/b/2.mp4", "https://media.video.test/3.mp4"]);

  assert.deepEqual(
    head.children().map(({ rel, href }) => ({ rel, href })),
    [
      { rel: "preconnect", href: "https://cuts.video.test" },
      { rel: "preconnect", href: "https://media.video.test" },
    ],
  );
  assert.notEqual(head.children()[0], first);
});
