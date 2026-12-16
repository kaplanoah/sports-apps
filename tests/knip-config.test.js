import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import knipConfig, { listUnusedCodeAllowances } from "../knip.config.mjs";
import { listApps } from "../worker/apps.mjs";

const UNUSED_CODE = ["files", "exports", "types", "nsExports", "nsTypes"];

test("only a league with no page yet may have unused code", () => {
  const root = mkdtempSync(join(tmpdir(), "leagues-"));
  try {
    mkdirSync(join(root, "nba/worker/src"), { recursive: true });
    mkdirSync(join(root, "wnba/page"), { recursive: true });
    mkdirSync(join(root, "wnba/worker/src"), { recursive: true });
    assert.deepEqual(listUnusedCodeAllowances(pathToFileURL(`${root}/`)), {
      "apps/nba/**": UNUSED_CODE,
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("knip checks every league with a page for unused code", () => {
  const allowed = Object.keys(knipConfig.ignoreIssues);
  for (const app of listApps())
    assert.ok(!allowed.includes(`apps/${app}/**`), `${app} has a page, so knip checks all of it`);
  assert.deepEqual(knipConfig.ignoreIssues, listUnusedCodeAllowances());
});
