/* global readNotificationIntent -- from notification-intent.js */
// Notification intent stays in the URL through the access gate and an interrupted load. A game the
// season shown doesn't have under the notification's ID may be kept under another ID the store
// knows it by, as when an old notification names a game by the league's number.
import { listOpenDialogs } from "./sheet.js";
import { openPageTab, readShownTab } from "./page-tabs.js";
import { SHEET_FETCH_TIMEOUT_MS } from "./sheet-reads.js";
import { RECORD_ID_PATH, isRecordId } from "./store-path.js";
import { fetchFromWorker } from "./worker-fetch.js";

/**
 * @param {{ showYear: (year: number) => any, openGame: (id: string) => boolean }} options
 *   `openGame` says whether the season shown has the game to open
 */
export async function openNotificationGame({ showYear, openGame }) {
  const url = new URL(location.href);
  const { isRequested, target } = readNotificationIntent(url.href);
  if (!isRequested) return;
  await closeNotificationDialogs();
  openPageTab("games");
  if (target) {
    try {
      await showYear(target.season);
      await openGameByAnyId(target.game, openGame);
    } catch {
      /* Games remains available when the requested season or the game's ID cannot be read. */
    }
  }
  url.searchParams.delete("game");
  url.searchParams.delete("season");
  history.replaceState(history.state, "", url);
}

/**
 * @param {string} id
 * @param {(id: string) => boolean} openGame
 */
async function openGameByAnyId(id, openGame) {
  if (!isStillOnGames() || openGame(id)) return;
  const kept = await fetchKeptGameId(id);
  if (kept !== id && isStillOnGames()) openGame(kept);
}

// A fan who moves on while the page reads the game's season or its ID keeps what they moved to.
const isStillOnGames = () => readShownTab() === "games" && !listOpenDialogs().length;

/** @param {string} id */
const fetchKeptGameId = async (id) =>
  (
    await fetchFromWorker(`${RECORD_ID_PATH}?type=game&id=${encodeURIComponent(id)}`, {
      reuseMs: 0,
      timeoutMs: SHEET_FETCH_TIMEOUT_MS,
      isExpected: (body) => isRecordId("game", body.id),
    })
  ).id;

function closeNotificationDialogs() {
  return Promise.all(
    listOpenDialogs().map(
      ({ dialog }) =>
        new Promise((resolve) => {
          dialog.addEventListener("close", () => resolve(undefined), { once: true });
          dialog.close();
        }),
    ),
  );
}
