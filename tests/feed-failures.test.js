import test from "node:test";
import assert from "node:assert/strict";
import { describeFeedFailures } from "../shared/worker/feed-failures.js";

test("the failures read in the league's order of its feeds, whichever failed first", () => {
  assert.equal(
    describeFeedFailures({ standings: "ESPN answered 503", months: "ESPN answered 403" }, [
      "months",
      "days",
      "standings",
    ]),
    "months: ESPN answered 403; standings: ESPN answered 503",
  );
});
