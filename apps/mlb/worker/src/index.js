import { forwardIdentityEvidence, IDENTITY_EVIDENCE_PATH } from "./identity-evidence.js";
import { DETAIL_READS } from "./detail-reads.js";
import { createDetailForwards } from "../../../../shared/worker/detail-reads.js";
import PAGE_FILES from "#page-files/mlb";
import { createAppWorker } from "../../../../shared/worker/app-worker.js";
import { SeasonStore, forwardToStore, readStoreHealth } from "./store.js";

export default createAppWorker({
  name: "mlb",
  pageFiles: PAGE_FILES,
  forwardToStore,
  readStoreHealth,
  reads: {
    ...createDetailForwards(DETAIL_READS, forwardToStore),
    [IDENTITY_EVIDENCE_PATH]: forwardIdentityEvidence,
  },
});

export { SeasonStore };
