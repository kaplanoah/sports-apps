import { identityPolicy } from "./identity-policy.js";
import { createReadDetail } from "./detail-reads.js";
import { choosePollDelay, listReminderGames } from "./adapters/wnba.js";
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
import { GAME_DETAIL_FIELDS, GAME_DETAILS_COLLECTION } from "./store-docs.js";
import { createWatchedGameLoader } from "./watched-games.js";

export { forwardToStore, readStoreHealth } from "../../../../shared/worker/season-store.js";

/**
 * @type {import("../../../../shared/worker/season-store.js").League<
 *   ReturnType<typeof import("./adapters/wnba.js").buildSnapshot>,
 *   Awaited<ReturnType<typeof SeasonUpdater.readUpdates>>
 * >}
 */
const league = {
  identity: identityPolicy,
  recordRenames: WNBA_RECORD_RENAMES,
  release: readReleaseCommit(PAGE_FILES),
  createLoadSnapshot: (storage, fetchImpl, readDoc, identityLookup) =>
    createSnapshotLoader({ storage, fetchImpl, readDoc, identityLookup }).loadSnapshot,
  loadCurrentSnapshot: SeasonUpdater.loadCurrentSnapshot,
  readUpdates: SeasonUpdater.readUpdates,
  saveSnapshot: SeasonUpdater.saveSnapshot,
  describeSnapshotStatus: SeasonUpdater.describeSnapshotStatus,
  listFeedFailures: SeasonUpdater.listFeedFailures,
  statusFields: SeasonUpdater.STATUS_FIELDS,
  choosePollDelay,
  listNotifications: SeasonUpdater.listNotifications,
  listReminderGames,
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
