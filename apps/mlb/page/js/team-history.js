import { html } from "#shared/html.js";

/** @typedef {import("#shared/team-sheet.js").TeamHistory} TeamHistory */

/**
 * Where each club that moved to another city was before, oldest first. A club that only changed its
 * name, like the Guardians, or moved within its own area, like the Angels, has none.
 * @type {Record<string, TeamHistory>}
 */
export const TEAM_HISTORIES = {
  ATH: {
    since: 2025,
    paragraphs: [
      html`Won five titles in Philadelphia: <b>1910</b>, <b>1911</b>, <b>1913</b>, <b>1929</b>, and <b>1930</b>. Moved to Kansas City in 1955. Moved to Oakland in 1968 and won four there: <b>1972</b>, <b>1973</b>, <b>1974</b>, and <b>1989</b>. Moved to Sacramento in 2025.`,
    ],
  },
  ATL: {
    since: 1966,
    paragraphs: [
      html`Won the <b>1914</b> title in Boston. Moved to Milwaukee in 1953 and won the <b>1957</b> title there. Moved to Atlanta in 1966.`,
    ],
  },
  BAL: {
    since: 1954,
    paragraphs: [
      html`Started in 1901 as the Milwaukee Brewers. Moved to St. Louis in 1902 and became the Browns. Moved to Baltimore in 1954 and became the Orioles. No titles in Milwaukee or St. Louis.`,
    ],
  },
  LAD: {
    since: 1958,
    paragraphs: [html`Won the <b>1955</b> title in Brooklyn. Moved to Los Angeles in 1958.`],
  },
  MIL: {
    since: 1970,
    paragraphs: [
      html`Started in 1969 as the Seattle Pilots. Moved to Milwaukee in 1970 and became the Brewers. No titles in Seattle.`,
    ],
  },
  MIN: {
    since: 1961,
    paragraphs: [
      html`Won the <b>1924</b> title as the Washington Senators. Moved to Minnesota in 1961 and became the Twins.`,
    ],
  },
  SF: {
    since: 1958,
    paragraphs: [
      html`Won five titles in New York: <b>1905</b>, <b>1921</b>, <b>1922</b>, <b>1933</b>, and <b>1954</b>. Moved to San Francisco in 1958.`,
    ],
  },
  TEX: {
    since: 1972,
    paragraphs: [
      html`Started in 1961 as the Washington Senators. Moved to Texas in 1972 and became the Rangers. No titles in Washington.`,
    ],
  },
  WSH: {
    since: 2005,
    paragraphs: [
      html`Started in 1969 as the Montreal Expos. Moved to Washington in 2005 and became the Nationals. No titles in Montreal.`,
    ],
  },
};
