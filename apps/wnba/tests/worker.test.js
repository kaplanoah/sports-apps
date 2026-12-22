import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

test("the Worker bundles with its page, and exports its store", async () => {
  const { buildWorker } = await import("../../../worker/build.mjs");
  const bundle = await import(
    `data:text/javascript,${encodeURIComponent(await buildWorker("wnba", { release: null }))}`
  );
  assert.equal(typeof bundle.SeasonStore, "function");
  const page = await bundle.default.fetch(new Request("https://app.example/k3y/"), {
    APP_KEY: "k3y",
  });
  assert.equal(page.status, 200);
  assert.match(await page.text(), /<title>WNBA<\/title>/);
});

test("the page serves both themes' icons and System's", async () => {
  const { listBundledFiles } = await import("../../../worker/build.mjs");
  const release = {
    version: "1.0.0",
    commit: "abc1234",
    builtAt: "2026-10-01T00:00:00Z",
    label: null,
  };
  const served = Object.keys(listBundledFiles("wnba", release));
  for (const icon of [
    "icon-180.png",
    "icon-light-180.png",
    "icon-system-180.png",
    "icon.svg",
    "icon-light.svg",
  ])
    assert.ok(served.includes(icon), icon);
});

test("each theme's icon draws its ball and its panels in that theme's colors", () => {
  const icons = {
    "icon-light.svg": { ball: "#ea6536", panels: "#f0f1e8" },
    "icon.svg": { ball: "#e35e31", panels: "#e5e7de" },
  };
  for (const [file, { ball, panels }] of Object.entries(icons)) {
    const svg = readFileSync(`${import.meta.dirname}/../page/${file}`, "utf8");
    assert.ok(svg.includes(`<circle cx="90" cy="90" r="58" fill="${ball}"/>`), file);
    assert.ok(svg.includes(`fill="${panels}" fill-rule="evenodd"`), file);
  }
});
