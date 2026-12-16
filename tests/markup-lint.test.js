import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { ESLint } from "eslint";
import { REPO_ROOT } from "./repo-files.js";

const eslint = new ESLint({ cwd: fileURLToPath(REPO_ROOT) });
const PAGE_FILES = ["shared/page/example.js", "apps/mlb/page/js/example.js"];
const MESSAGES = [
  "Write markup with setHtml from html.js.",
  "Build markup with html from html.js, which escapes what it holds.",
];

/**
 * The errors lint reports for `code` written in the page file at `filePath`, about writing markup.
 * @param {string} code
 * @param {string} filePath
 */
async function listMarkupErrors(code, filePath) {
  const [result] = await eslint.lintText(code, {
    filePath: fileURLToPath(new URL(filePath, REPO_ROOT)),
  });
  return result.messages.filter(({ message }) => MESSAGES.includes(message));
}

const UNESCAPED = {
  "an innerHTML write": "element.innerHTML = text;",
  "an outerHTML write": "element.outerHTML = text;",
  "an insertAdjacentHTML call": 'element.insertAdjacentHTML("beforeend", text);',
  "text marked as markup":
    'import { Markup } from "./html.js";\nexport const shown = new Markup(text);',
  "text marked as markup under another name":
    'import { Markup as Trusted } from "./html.js";\nexport const shown = new Trusted(text);',
  "text marked as markup off the module":
    'import * as markup from "./html.js";\nexport const shown = new markup.Markup(text);',
};

const ESCAPED = {
  "a template's markup":
    'import { html } from "./html.js";\nexport const shown = html`<b>${text}</b>`;',
  "markup written with setHtml": 'import { setHtml } from "./html.js";\nsetHtml(element, text);',
  "markup named as a type":
    '/** @param {import("./html.js").Markup} shown */\nexport const writeShown = (shown) => setHtml(element, shown);',
};

for (const filePath of PAGE_FILES) {
  for (const [name, code] of Object.entries(UNESCAPED))
    test(`lint rejects ${name} in ${filePath}`, async () => {
      assert.equal((await listMarkupErrors(code, filePath)).length, 1);
    });

  for (const [name, code] of Object.entries(ESCAPED))
    test(`lint lets ${name} pass in ${filePath}`, async () => {
      assert.deepEqual(await listMarkupErrors(code, filePath), []);
    });
}

test("lint lets html.js build markup", async () => {
  assert.deepEqual(
    await listMarkupErrors("export const shown = new Markup(text);", "shared/page/html.js"),
    [],
  );
});
