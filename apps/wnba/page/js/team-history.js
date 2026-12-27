import { html } from "#shared/html.js";

/** @typedef {import("#shared/team-sheet.js").TeamHistory} TeamHistory */

/**
 * Where each team that moved to another city was before, oldest first, and, for one that has moved
 * on, where it went.
 * @type {Record<string, TeamHistory>}
 */
export const TEAM_HISTORIES = {
  CON: {
    since: 2003,
    paragraphs: [
      html`Started in 1999 as the Orlando Miracle, who never won a title. Moved to Connecticut in 2003 and became the Sun. Moved to Houston in 2027 and became the Comets, who haven't won one yet.`,
    ],
  },
  DAL: {
    since: 2016,
    paragraphs: [
      html`Won three titles as the Detroit Shock: <b>2003</b>, <b>2006</b>, and <b>2008</b>. Moved to Tulsa in 2010. Moved to Dallas in 2016 and became the Wings.`,
    ],
  },
  HOU: {
    since: 2027,
    paragraphs: [
      html`Started in 1999 as the Orlando Miracle. Moved to Connecticut in 2003 and became the Sun. Moved to Houston in 2027 and became the Comets. No titles in Orlando or Connecticut.`,
      html`A different Comets team won the first four WNBA titles, from <b>1997</b> to <b>2000</b>, and played in Houston until 2008`,
    ],
  },
  LVA: {
    since: 2018,
    paragraphs: [
      html`Started in 1997 as the Utah Starzz. Moved to San Antonio in 2003 and became the Silver Stars. Moved to Las Vegas in 2018 and became the Aces. No titles in Utah or San Antonio.`,
    ],
  },
};
