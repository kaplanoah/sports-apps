import test, { afterEach } from "node:test";
import assert from "node:assert/strict";
import { readNewsChoices } from "../shared/page/news-choices.js";
import { dropSavedStorage, useSavedStorage } from "./saved-storage.js";

afterEach(dropSavedStorage);

test("a device keeps only the switches saved as on or off", () => {
  useSavedStorage(new Map([["newsChoices", '{"paywalled":false,"team":"yes"}']]));

  assert.deepEqual(readNewsChoices(), { paywalled: false });
});

test("a saved list or null in place of the switches leaves every one on", () => {
  for (const stored of ["[true,false]", "null"]) {
    useSavedStorage(new Map([["newsChoices", stored]]));

    assert.deepEqual(readNewsChoices(), {});
  }
});
