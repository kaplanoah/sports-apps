import { createTeamFinder } from "#shared/team-finder.js";

// Keyed by each team's three-letter code. `espnId` is ESPN's team ID, which its scoreboards,
// standings, and rosters name teams by. Colors are the top and bottom of the team's dot, in the
// shades of its own logo, and `dotSplit` is the share of the dot, in percent, its top takes: a
// lighter half looks larger, so it gets a little less, by eye. `chartColors` are what the game
// sheet draws the team's side of its charts and bars in, on each theme, first choice then other,
// each its color made just dark or light enough for the team's name to read in it. The first choice
// is the color that best tells the team apart, which is usually its dot's top. A first choice too
// gray or too dark to tell apart at a mark's size, like the Storm's green and the Tempo's bordeaux,
// is made stronger, and on Maple lighter, at its own hue; where that takes it lighter than text
// needs, `nameColors` keeps the shade of it the team's name and numbers read in. `markColors` mark
// a player on the curves of her sheet, on each theme: the color its first chart color comes from,
// made only as dark or light as a mark needs to stand out, so it stays as near the team's own as it
// can. `titles` are the seasons the franchise won the WNBA Finals before the current one, which the
// page counts from its bracket, and `titlesAs` names the team the franchise was when it won them,
// if it has since moved. `firstSeason` and `lastSeason` bound the seasons a team plays under its
// name, for one that hasn't played in every season the store keeps: a team that moved stays here,
// so its past seasons keep it. `listTeamCodes` gives a season's teams, and a lookup by code or id
// takes any.
export const TEAMS = {
  ATL: {
    espnId: 20,
    city: "Atlanta",
    name: "Dream",
    color: "#e3173e",
    color2: "#4891ce",
    dotSplit: 51,
    chartColors: { light: ["#bb012e", "#0b5f99"], dark: ["#ff3e54", "#4891ce"] },
    markColors: { light: "#e3173e", dark: "#e3173e" },
    titles: [],
  },
  CHI: {
    espnId: 19,
    city: "Chicago",
    name: "Sky",
    color: "#4d90cd",
    color2: "#ffd520",
    dotSplit: 51,
    chartColors: { light: ["#186099", "#6f5b01"], dark: ["#4d90cd", "#ffd520"] },
    markColors: { light: "#4d90cd", dark: "#4d90cd" },
    titles: [2021],
  },
  CON: {
    espnId: 18,
    city: "Connecticut",
    name: "Sun",
    color: "#f05023",
    color2: "#0a2240",
    dotSplit: 49,
    chartColors: { light: ["#ae2d00", "#0a2240"], dark: ["#f45427", "#708cb1"] },
    markColors: { light: "#f05023", dark: "#f05023" },
    titles: [],
    lastSeason: 2026,
  },
  DAL: {
    espnId: 3,
    city: "Dallas",
    name: "Wings",
    color: "#002b5c",
    color2: "#c4d600",
    dotSplit: 52,
    chartColors: { light: ["#5a6200", "#002b5c"], dark: ["#c4d600", "#618dc6"] },
    markColors: { light: "#89951a", dark: "#c4d600" },
    titles: [2003, 2006, 2008],
    titlesAs: "Detroit Shock",
  },
  GSV: {
    espnId: 129689,
    city: "Golden State",
    name: "Valkyries",
    color: "#b896d4",
    color2: "#000000",
    dotSplit: 48,
    chartColors: { light: ["#6f4f88", "#000000"], dark: ["#b896d4", "#e4e4e4"] },
    markColors: { light: "#a380bd", dark: "#b896d4" },
    titles: [],
    firstSeason: 2025,
  },
  HOU: {
    espnId: 4,
    city: "Houston",
    name: "Comets",
    color: "#ce0e2d",
    color2: "#0c2340",
    dotSplit: 51,
    chartColors: { light: ["#bc0025", "#0c2340"], dark: ["#f94b53", "#7089b0"] },
    markColors: { light: "#ce0e2d", dark: "#d21a32" },
    titles: [],
    firstSeason: 2027,
  },
  IND: {
    espnId: 5,
    city: "Indiana",
    name: "Fever",
    color: "#20305d",
    color2: "#fad412",
    dotSplit: 52,
    chartColors: { light: ["#20305d", "#6d5b00"], dark: ["#748abe", "#fad412"] },
    markColors: { light: "#20305d", dark: "#566a9c" },
    titles: [2012],
  },
  LAS: {
    espnId: 6,
    city: "Los Angeles",
    name: "Sparks",
    color: "#552583",
    color2: "#fdb927",
    dotSplit: 52,
    chartColors: { light: ["#552583", "#7a5600"], dark: ["#a275d9", "#fdb927"] },
    markColors: { light: "#552583", dark: "#8355b6" },
    titles: [2001, 2002, 2016],
  },
  LVA: {
    espnId: 17,
    city: "Las Vegas",
    name: "Aces",
    color: "#000000",
    color2: "#a7a8aa",
    dotSplit: 52,
    chartColors: { light: ["#000000", "#5c5d5e"], dark: ["#e4e4e4", "#a7a8aa"] },
    markColors: { light: "#000000", dark: "#a7a8aa" },
    titles: [2022, 2023, 2025],
  },
  MIN: {
    espnId: 8,
    city: "Minnesota",
    name: "Lynx",
    color: "#315c98",
    color2: "#6cc32e",
    dotSplit: 51,
    chartColors: { light: ["#315c98", "#326900"], dark: ["#5f8ccc", "#6cc32e"] },
    markColors: { light: "#315c98", dark: "#406caa" },
    titles: [2011, 2013, 2015, 2017],
  },
  NYL: {
    espnId: 9,
    city: "New York",
    name: "Liberty",
    color: "#87d5b5",
    color2: "#100f0d",
    dotSplit: 48,
    chartColors: { light: ["#11694d", "#100f0d"], dark: ["#87d5b5", "#e4e4e4"] },
    markColors: { light: "#4f9c7e", dark: "#87d5b5" },
    titles: [2024],
  },
  PDX: {
    espnId: 132052,
    city: "Portland",
    name: "Fire",
    color: "#c8102e",
    color2: "#ffffff",
    dotSplit: 52,
    chartColors: { light: ["#bb0127", "#5c5c5c"], dark: ["#f74c54", "#ffffff"] },
    markColors: { light: "#c8102e", dark: "#ce1b33" },
    titles: [],
    firstSeason: 2026,
  },
  PHX: {
    espnId: 11,
    city: "Phoenix",
    name: "Mercury",
    color: "#fa4b0a",
    color2: "#3c286e",
    dotSplit: 50,
    chartColors: { light: ["#aa2f02", "#3c286e"], dark: ["#fa4b0a", "#8f7fcd"] },
    markColors: { light: "#fa4b0a", dark: "#fa4b0a" },
    titles: [2007, 2009, 2014],
  },
  SEA: {
    espnId: 14,
    city: "Seattle",
    name: "Storm",
    color: "#2c5235",
    color2: "#fee11a",
    dotSplit: 52,
    chartColors: { light: ["#02823b", "#6a5d01"], dark: ["#599968", "#fee11a"] },
    nameColors: { light: "#016d31" },
    markColors: { light: "#2c5235", dark: "#4d7455" },
    titles: [2004, 2010, 2018, 2020],
  },
  TOR: {
    espnId: 131935,
    city: "Toronto",
    name: "Tempo",
    color: "#441e36",
    color2: "#b3c7e7",
    dotSplit: 51,
    chartColors: { light: ["#772d5e", "#4c5d79"], dark: ["#ab7d98", "#b3c7e7"] },
    markColors: { light: "#441e36", dark: "#875c76" },
    titles: [],
    firstSeason: 2026,
  },
  WAS: {
    espnId: 16,
    city: "Washington",
    name: "Mystics",
    color: "#002b5c",
    color2: "#e03a3e",
    dotSplit: 51,
    chartColors: { light: ["#bc021f", "#002b5c"], dark: ["#f44e4e", "#618dc6"] },
    markColors: { light: "#e03a3e", dark: "#e03a3e" },
    titles: [2019],
  },
};

export const findTeamCodeByEspnId = createTeamFinder(TEAMS, "espnId");

/**
 * The codes of the teams that play in a season.
 * @param {number} season
 */
export const listTeamCodes = (season) =>
  Object.entries(TEAMS)
    .filter(
      ([, { firstSeason = -Infinity, lastSeason = Infinity }]) =>
        firstSeason <= season && season <= lastSeason,
    )
    .map(([code]) => code);
