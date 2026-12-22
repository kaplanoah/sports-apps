import fs from "node:fs";
import path from "node:path";
import { findTeamCodeByEspnId } from "../../page/js/teams.js";
import { nameEspnNetworksRequest } from "../../../../shared/worker/espn-adapter.js";
import { ESPN_SPORT } from "../../worker/src/espn.js";
import { fetchEspnJsonAsWorker } from "./espn-recording.js";

// Records the last period of every final in each month asked for, from ESPN's scoreboard of the
// month, as the start and teams of each final with the period its box score ends in. Run with
// NODE_USE_ENV_PROXY=1 behind a proxy.

/** @param {any} event */
function trimFinal(event) {
  const [competition] = event.competitions;
  /** @param {"away" | "home"} place */
  const findTeam = (place) =>
    findTeamCodeByEspnId(
      String(
        competition.competitors.find((/** @type {any} */ each) => each.homeAway === place).team.id,
      ),
    );
  return {
    start: event.date,
    away: findTeam("away"),
    home: findTeam("home"),
    period: competition.status.period,
  };
}

/**
 * @param {string} name
 * @param {string[]} months each as YYYYMM
 */
async function recordFixture(name, months) {
  const answers = await Promise.all(
    months.map((month) => fetchEspnJsonAsWorker(nameEspnNetworksRequest(ESPN_SPORT, month))),
  );
  const finals = answers
    .flatMap((answer) => answer.events)
    .filter((event) => event.competitions[0].status.type.state === "post")
    .map(trimFinal);
  const file = path.join(import.meta.dirname, `${name}.json`);
  fs.writeFileSync(file, JSON.stringify({ recordedAt: new Date().toISOString(), finals }));
  console.log(`Wrote ${file}`);
}

const [name, ...months] = process.argv.slice(2);
if (!name || !months.length || !months.every((month) => /^\d{6}$/.test(month))) {
  console.error("usage: node apps/wnba/tests/fixtures/record-espn-periods.js <name> <YYYYMM>...");
  process.exit(1);
}
recordFixture(name, months).catch((error) => {
  console.error(error.message);
  process.exit(1);
});
