import { test } from "node:test";
import assert from "node:assert/strict";
import { html } from "../shared/page/html.js";
import { renderSheetPart } from "../shared/page/sheet-part.js";
import { listOpenSheets, reopenSheets } from "../shared/page/sheet-reopen.js";
import {
  refreshTeamSheet,
  renderTeamDetail,
  renderTeamSheetButton,
  renderTeamStats,
  renderTitles,
  startTeamSheet,
} from "../shared/page/team-sheet.js";
import { stripTags } from "./text.js";

// Stand-ins for the page's team sheet, a dialog of its own here, and its parts, on a wide screen
// without motion, whose body never changes size.
function createPage() {
  globalThis.matchMedia = /** @type {any} */ (
    (query) => ({ matches: query.includes("reduced-motion") })
  );
  globalThis.ResizeObserver = /** @type {any} */ (
    class {
      observe() {}
    }
  );
  const dialog = Object.assign(new EventTarget(), {
    id: "teamSheet",
    open: false,
    scrollTop: 0,
    showModal() {
      dialog.open = true;
    },
    close() {
      dialog.open = false;
      dialog.dispatchEvent(new Event("close"));
    },
    closest: () => dialog,
    contains: () => true,
    getAttribute: () => null,
    setAttribute() {},
    removeAttribute() {},
    querySelector: () => null,
  });
  const elements = {
    teamSheet: dialog,
    teamTitle: { innerHTML: "" },
    teamNote: { innerHTML: "" },
    teamBody: Object.assign(new EventTarget(), { innerHTML: "", querySelector: () => null }),
  };
  const document = Object.assign(new EventTarget(), {
    activeElement: null,
    fonts: new EventTarget(),
    getElementById: (id) => elements[id],
  });
  globalThis.document = /** @type {any} */ (document);
  return { dialog, elements, document };
}

// A tap on something inside a button whose data-team names the team, or inside none for null.
function tapTeam(document, team) {
  const event = new Event("click");
  Object.defineProperty(event, "target", {
    value: { closest: () => (team ? { dataset: { team } } : null) },
  });
  document.dispatchEvent(event);
}

const page = createPage();
let season = "the season so far";
/** @param {string} team */
function renderSheet(team) {
  const sheet = { heading: html`<b>${team}</b>`, note: `${team} note` };
  return { ...sheet, body: html`<p>${season}</p>` };
}

/** @type {string[]} */
const filledSections = [];
let sectionsRead = "nothing read";

startTeamSheet({
  isTeam: (team) => ["NYY", "BOS", "NYM"].includes(team),
  renderSheet,
  fillSections: (team) => filledSections.push(team),
  sectionsKeeper: {
    read: () => sectionsRead,
    reopen: (saved) => filledSections.push(`took back ${saved}`),
  },
});

test("a tap on a team's button opens its sheet, and a tap on another's shows that one in its place", () => {
  tapTeam(page.document, "NYY");
  assert.equal(page.dialog.open, true);
  assert.equal(page.elements.teamTitle.innerHTML, "<b>NYY</b>");
  assert.equal(page.elements.teamNote.innerHTML, "NYY note");
  tapTeam(page.document, "BOS");
  assert.equal(page.elements.teamTitle.innerHTML, "<b>BOS</b>");
  page.dialog.close();
});

test("a tap on a team the league doesn't know, or on nothing that names a team, opens nothing", () => {
  tapTeam(page.document, "XYZ");
  tapTeam(page.document, null);
  assert.equal(page.dialog.open, false);
});

test("an open sheet redraws from the season as it is now, and a closed one is left as it was", () => {
  tapTeam(page.document, "NYY");
  season = "a new win";
  refreshTeamSheet();
  assert.equal(page.elements.teamBody.innerHTML, "<p>a new win</p>");
  page.dialog.close();
  season = "another win";
  refreshTeamSheet();
  assert.equal(page.elements.teamBody.innerHTML, "<p>a new win</p>");
});

test("the close button closes the sheet", () => {
  tapTeam(page.document, "NYY");
  const closeButton = { classList: { contains: () => false } };
  const event = new Event("click");
  Object.defineProperty(event, "target", {
    value: {
      closest: (/** @type {string} */ selector) =>
        selector === ".sheet-close" ? closeButton : null,
    },
  });
  page.dialog.dispatchEvent(event);
  assert.equal(page.dialog.open, false);
});

test("a team's button is named by what it shows, then that it opens the team, and keeps any class of what it holds", () => {
  assert.equal(
    renderTeamSheetButton({ team: "NYY", content: "Yankees" }).text,
    '<button type="button" class="team-open" data-team="NYY">Yankees<span class="spoken-only">, team details</span></button>',
  );
  assert.match(
    renderTeamSheetButton({ team: "NYY", content: "Yankees", className: "club" }).text,
    /^<button type="button" class="club team-open" data-team="NYY"/,
  );
});

test("a team's numbers leave out any it has none for, and show nothing when it has none", () => {
  const stats = /** @type {import("../shared/page/html.js").Markup} */ (
    renderTeamStats([
      ["PCT", ".574"],
      ["GB", null],
      ["Magic", 3],
    ])
  );
  assert.deepEqual(
    [
      ...stats.text.matchAll(
        /<span class="team-label">(.*?)<\/span><b class="tabular">(.*?)<\/b>/g,
      ),
    ].map(([, label, value]) => `${label} ${value}`),
    ["PCT .574", "Magic 3"],
  );
  assert.equal(renderTeamStats([["GB", null]]), false);
});

test("a team's numbers sit three to a row unless the caller asks for another count", () => {
  const readColumns = (/** @type {any} */ stats) =>
    String(stats).match(/--team-stat-columns: (\d+)/)?.[1];
  assert.equal(readColumns(renderTeamStats([["PCT", ".574"]])), "3");
  assert.equal(readColumns(renderTeamStats([["PCT", ".574"]], 5)), "5");
});

test("a team's line of facts follows its label", () => {
  assert.equal(stripTags(renderTeamDetail("Titles", html`<b>2</b> 2009`)), "Titles2 2009");
});

// What markup reads as, each separator a bar, and runs of space one.
const readText = (markup) =>
  stripTags(String(markup).replace(/&bull;/g, " | "))
    .replace(/\s+/g, " ")
    .trim();

test("a team's titles list how many it has won and every season, however many, and none for a team without", () => {
  const years = [2018, 2013, 2007, 2004, 1918, 1916, 1915, 1912, 1903];
  assert.equal(
    readText(renderTitles(years, { aside: "8 yrs ago" })),
    `Titles 8 yrs ago 9 | ${years.join(", ")}`,
  );
  assert.equal(readText(renderTitles([], { aside: "Since 1977" })), "Titles Since 1977 None");
});

test("a team that moved counts only the titles won since, and its history tells of the rest", () => {
  const history = {
    since: 1958,
    paragraphs: [html`Won the <b>1955</b> title in Brooklyn.`, html`Moved in 1958.`],
  };
  assert.equal(
    readText(renderTitles([1959, 1958, 1955], { history, aside: "Last year" })),
    "Titles Last year 2 | 1959, 1958 History Won the 1955 title in Brooklyn.Moved in 1958.",
  );
  assert.match(
    renderTitles([1955], { history }).text,
    /<p>Won the <b>1955<\/b> title in Brooklyn\.<\/p>\s*<p>Moved in 1958\.<\/p>/,
  );
});

test("a team that has won only before it moved says none, without how long ago its last title was", () => {
  const history = { since: 1958, paragraphs: [html`Won the <b>1955</b> title.`] };
  assert.equal(
    readText(renderTitles([1955], { history, aside: "4 yrs ago" })),
    "Titles None History Won the 1955 title.",
  );
  assert.equal(
    readText(renderTitles([], { history, aside: "Since 1901" })),
    "Titles Since 1901 None History Won the 1955 title.",
  );
});

test("a sheet a reload put back open shows its team again, and one the league doesn't know closes", () => {
  tapTeam(page.document, "BOS");
  const saved = listOpenSheets();
  tapTeam(page.document, "NYY");
  page.dialog.close();

  page.dialog.open = true;
  reopenSheets(saved);
  assert.equal(page.dialog.open, true);
  assert.equal(page.elements.teamTitle.innerHTML, "<b>BOS</b>");
  page.dialog.close();

  page.dialog.open = true;
  reopenSheets([{ id: "teamSheet", scrollTop: 0, subject: { team: "XYZ" } }]);
  assert.equal(page.dialog.open, false);
});

test("a sheet a reload put back open hands the league's sections what they read, before filling them again", () => {
  tapTeam(page.document, "NYM");
  sectionsRead = "the Mets' roster";
  const saved = listOpenSheets();
  page.dialog.close();
  sectionsRead = "nothing read";
  filledSections.length = 0;

  page.dialog.open = true;
  reopenSheets(saved);
  assert.deepEqual(filledSections, ["took back the Mets' roster", "NYM"]);
  page.dialog.close();
});

test("a sheet's part has its title, and a note across from it only when it has one", () => {
  const part = renderSheetPart("Playoffs", html`<p>Games</p>`, "Alive");
  assert.match(part.text, /<h3>Playoffs<\/h3>\s*<span>Alive<\/span>/);
  assert.match(part.text, /<p>Games<\/p>/);
  assert.doesNotMatch(renderSheetPart("Season", html`<p>Stats</p>`).text, /<span>/);
});

test("a league fills its sections after the first for each team the sheet shows, and again as the sheet redraws", () => {
  filledSections.length = 0;
  tapTeam(page.document, "NYM");
  tapTeam(page.document, "NYY");
  refreshTeamSheet();
  assert.deepEqual(filledSections, ["NYM", "NYY", "NYY"]);
  page.dialog.close();
});
