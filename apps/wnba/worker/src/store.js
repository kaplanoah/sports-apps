import { identityPolicy } from "./identity-policy.js";
import { createReadDetail } from "./detail-reads.js";
import { STATUS_FIELDS } from "../../../../shared/worker/espn-basketball.js";
import PAGE_FILES from "#page-files/wnba";
import { readReleaseCommit } from "../../../../shared/worker/app-worker.js";
import { createSeasonStore } from "../../../../shared/worker/season-store.js";
import * as SeasonUpdater from "./season-updater.js";
import { createWnbaGameDetailsJob } from "./game-details-updater.js";
import { createHighlightsUpdater } from "./highlights-updater.js";
import { createWnbaNewsJob } from "./news-updater.js";
import { WNBA_RECORD_RENAMES } from "./record-renames.js";
import { PLAYER_JOB, createPlayerJob } from "./player-updater.js";
import { createSnapshotLoader } from "./snapshot.js";
import { wnba } from "./espn-season.js";
import { GAME_DETAIL_FIELDS, GAME_DETAILS_COLLECTION } from "./store-docs.js";
import { createWatchedGameLoader } from "./watched-games.js";

export { forwardToStore, readStoreHealth } from "../../../../shared/worker/season-store.js";

/**
 * @type {import("../../../../shared/worker/season-store.js").League<
 *   ReturnType<typeof wnba.buildSnapshot>,
 *   Awaited<ReturnType<typeof wnba.readUpdates>>
 * >}
 */
const league = {
  identity: identityPolicy,
  recordRenames: WNBA_RECORD_RENAMES,
  release: readReleaseCommit(PAGE_FILES),
  createLoadSnapshot: (storage, fetchImpl, readDoc, identityLookup) =>
    createSnapshotLoader({ storage, fetchImpl, readDoc, identityLookup }).loadSnapshot,
  loadCurrentSnapshot: wnba.loadCurrentSnapshot,
  readUpdates: wnba.readUpdates,
  saveSnapshot: SeasonUpdater.saveSnapshot,
  describeSnapshotStatus: wnba.describeSnapshotStatus,
  statusFields: STATUS_FIELDS,
  choosePollDelay: wnba.choosePollDelay,
  listNotifications: SeasonUpdater.listNotifications,
  listReminderGames: SeasonUpdater.listReminderGames,
  detailsCollection: GAME_DETAILS_COLLECTION,
  detailFields: GAME_DETAIL_FIELDS,
  createLoadDetails: (options) => createWatchedGameLoader(options),
  createReadDetail,
  backgroundJobs: {
    games: createWnbaGameDetailsJob(),
    highlights: createHighlightsUpdater(),
    news: createWnbaNewsJob(),
    [PLAYER_JOB]: createPlayerJob(),
  },
};

export const SeasonStore = createSeasonStore(league);
