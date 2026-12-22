import { identityPolicy } from "./identity-policy.js";
import { nba } from "./espn-season.js";
import { createSeasonStore } from "../../../../shared/worker/season-store.js";
import { STATUS_FIELDS } from "../../../../shared/worker/espn-basketball.js";

export { forwardToStore, readStoreHealth } from "../../../../shared/worker/season-store.js";

/**
 * @type {import("../../../../shared/worker/season-store.js").League<
 *   ReturnType<typeof nba.buildSnapshot>,
 *   Awaited<ReturnType<typeof nba.readUpdates>>
 * >}
 */
const league = {
  identity: identityPolicy,
  createLoadSnapshot: (storage, fetchImpl, readDoc, identityLookup) =>
    nba.createSnapshotLoader({ storage, fetchImpl, readDoc, identityLookup }).loadSnapshot,
  loadCurrentSnapshot: nba.loadCurrentSnapshot,
  readUpdates: nba.readUpdates,
  saveSnapshot: nba.saveSnapshot,
  describeSnapshotStatus: nba.describeSnapshotStatus,
  statusFields: STATUS_FIELDS,
  choosePollDelay: nba.choosePollDelay,
  // The NBA has no page to tell anyone of its finals.
  listNotifications: () => [],
};

export const SeasonStore = createSeasonStore(league);
