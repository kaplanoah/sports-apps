import test from "node:test";
import assert from "node:assert/strict";
import { listLintMessages } from "./lint.js";

const PAGE_FILES = ["shared/page/example.js", "apps/mlb/page/js/example.js"];
const WRITE_MESSAGE = "Write markup with setHtml from html.js.";
const MARKUP_MESSAGE = "Build markup with html from html.js, which escapes what it holds.";

/**
 * The errors lint reports for `code` written in the page file at `filePath`, with `message`.
 * @param {string} code
 * @param {string} filePath
 * @param {string} message
 */
const listErrors = async (code, filePath, message) =>
  (await listLintMessages(code, filePath)).filter((reported) => reported === message);

const UNESCAPED_WRITES = {
  "an innerHTML write": "element.innerHTML = text;",
  "an outerHTML write": "element.outerHTML = text;",
  "an insertAdjacentHTML call": 'element.insertAdjacentHTML("beforeend", text);',
};

const MARKED_TEXT = {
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
  for (const [name, code] of Object.entries(UNESCAPED_WRITES))
    test(`lint rejects ${name} in ${filePath}`, async () => {
      assert.equal((await listErrors(code, filePath, WRITE_MESSAGE)).length, 1);
    });

  for (const [name, code] of Object.entries(MARKED_TEXT))
    test(`lint rejects ${name} in ${filePath}`, async () => {
      assert.equal((await listErrors(code, filePath, MARKUP_MESSAGE)).length, 1);
    });

  for (const [name, code] of Object.entries(ESCAPED))
    test(`lint lets ${name} pass in ${filePath}`, async () => {
      const messages = await listLintMessages(code, filePath);
      assert.deepEqual(
        messages.filter((message) => message === WRITE_MESSAGE || message === MARKUP_MESSAGE),
        [],
      );
    });
}
