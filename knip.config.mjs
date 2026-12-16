// Knip fails on unused files, exports, and types everywhere but in a league whose page isn't built
// yet, since its backend merges first, before the page that will use it. Once the league has a
// page/, the allowance ends, and knip checks its code as every other league's.
import { existsSync, readdirSync } from "node:fs";

const APPS_ROOT = new URL("apps/", import.meta.url);
/** @type {("files" | "exports" | "types" | "nsExports" | "nsTypes")[]} */
const UNUSED_CODE = ["files", "exports", "types", "nsExports", "nsTypes"];

/** @param {URL} appsRoot the folder that holds every league's app */
const listLeaguesWithoutPage = (appsRoot) =>
  readdirSync(appsRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .filter((app) => !existsSync(new URL(`${app}/page/`, appsRoot)))
    .sort();

/** @param {URL} [appsRoot] */
export const listUnusedCodeAllowances = (appsRoot = APPS_ROOT) =>
  Object.fromEntries(
    listLeaguesWithoutPage(appsRoot).map((app) => [`apps/${app}/**`, UNUSED_CODE]),
  );

/** @satisfies {import("knip").KnipConfig} */
export default {
  stryker: false,
  entry: [
    "stryker.config.mjs",
    "tests/no-network.js",
    "apps/*/page/js/app.js",
    "shared/page/pick-theme.js",
    "shared/page/page-move.js",
    "apps/*/page/js/gate-theme.js",
    "apps/*/worker/src/index.js",
    "services/*/worker/src/index.js",
    "worker/*.mjs",
    "tests/*.test.js",
    "tests/browser/serve.mjs",
    "shared/page/push-worker.js",
    "shared/page/offline-worker.js",
    "shared/page/service-worker-steps.js",
    "shared/page/draw-channel-tag-age.js",
    "shared/page/draw-home-screen-asks.js",
    "shared/page/tuning-panel.js",
    "shared/page/long-away.js",
    "shared/page/open-last-tab.js",
    "shared/page/notification-intent.js",
    "shared/page/season-header.js",
    "shared/page/show-last-drawn.js",
    "shared/page/slow-load.js",
    "shared/page/gate.js",
    "shared/page/release-guard.js",
    "apps/*/tests/*.test.js",
    "services/*/tests/*.test.js",
    "apps/*/tests/browser/**/*.spec.mjs",
    "apps/*/tests/fixtures/record*.js",
    ".claude/hooks/*.mjs",
    ".githooks/*.mjs",
  ],
  project: [
    "apps/*/page/js/**/*.js",
    "apps/*/worker/**/*.{js,mjs}",
    "apps/*/tests/**/*.{js,mjs}",
    "services/**/*.{js,mjs}",
    "shared/**/*.js",
    "worker/**/*.{js,mjs}",
    "tests/**/*.{js,mjs}",
    "*.mjs",
    ".claude/hooks/*.mjs",
    ".githooks/*.mjs",
  ],
  ignore: ["apps/*/page/js/sortable.min.js"],
  ignoreBinaries: ["jq", "codex", "openssl"],
  ignoreDependencies: ["cloudflare"],
  ignoreIssues: listUnusedCodeAllowances(),
};
