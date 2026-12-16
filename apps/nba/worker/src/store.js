import { identityPolicy } from "./identity-policy.js";
import { choosePollDelay } from "./adapters/nba.js";
import { createSeasonStore } from "../../../../shared/worker/season-store.js";
import * as SeasonUpdater from "./season-updater.js";
import { createSnapshotLoader } from "./snapshot.js";

export { forwardToStore, readStoreHealth } from "../../../../shared/worker/season-store.js";

/**
 * @type {import("../../../../shared/worker/season-store.js").League<
 *   ReturnType<typeof import("./adapters/nba.js").buildSnapshot>,
 *   Awaited<ReturnType<typeof SeasonUpdater.readUpdates>>
 * >}
 */
const league = {
  identity: identityPolicy,
  createLoadSnapshot: (storage, fetchImpl, readDoc, identityLookup) =>
    createSnapshotLoader({ storage, fetchImpl, readDoc, identityLookup }).loadSnapshot,
  loadCurrentSnapshot: SeasonUpdater.loadCurrentSnapshot,
  readUpdates: SeasonUpdater.readUpdates,
  saveSnapshot: SeasonUpdater.saveSnapshot,
  describeSnapshotStatus: SeasonUpdater.describeSnapshotStatus,
  statusFields: SeasonUpdater.STATUS_FIELDS,
  choosePollDelay,
  listNotifications: SeasonUpdater.listNotifications,
};

export const SeasonStore = createSeasonStore(league);
