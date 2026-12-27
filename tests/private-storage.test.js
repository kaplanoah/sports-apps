import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { decryptText, encryptText } from "../shared/worker/encryption.js";
import { createPrivateStorage } from "../shared/worker/private-storage.js";
import { createDurableObjectContext } from "./durable-object-context.js";

const KEY = randomBytes(32);
const SECRET = KEY.toString("base64url");
const RECORD = { endpoint: "https://push.example.com/device" };
const encryptRecord = (storageKey, value) => ({
  encrypted: encryptText(JSON.stringify(value), KEY, [storageKey]),
});

test("encrypted text opens only with its key, in its place, unchanged", () => {
  const stored = encryptText("a report", KEY, ["payload:1"]);
  assert.ok(!stored.includes("a report"));
  assert.equal(decryptText(stored, KEY, ["payload:1"]), "a report");
  assert.equal(decryptText(stored, randomBytes(32), ["payload:1"]), null);
  assert.equal(decryptText(stored, KEY, ["payload:2"]), null);
  assert.equal(decryptText(`${stored.slice(0, -4)}AAAA`, KEY, ["payload:1"]), null);
  assert.equal(decryptText("a report", KEY, ["payload:1"]), null);
});

test("the same text is stored differently each time", () => {
  assert.notEqual(encryptText("a", KEY, ["x"]), encryptText("a", KEY, ["x"]));
});

test("private storage reads encrypted and plain records alike, in a transaction too", async () => {
  const { ctx } = createDurableObjectContext();
  await ctx.storage.put({ "push:a": encryptRecord("push:a", RECORD), "push:b": RECORD });
  const storage = createPrivateStorage(ctx.storage, SECRET);
  const readBoth = async (source) => {
    assert.deepEqual(await source.get("push:a"), RECORD);
    assert.deepEqual(await source.get("push:b"), RECORD);
    assert.equal(await source.get("push:none"), undefined);
    assert.deepEqual(
      [...(await source.list({ prefix: "push:" }))],
      [
        ["push:a", RECORD],
        ["push:b", RECORD],
      ],
    );
  };
  await readBoth(storage);
  await storage.transaction(readBoth);
});

test("a record that can't be opened is an error, never a missing one", async () => {
  const { ctx } = createDurableObjectContext();
  await ctx.storage.put("push:a", encryptRecord("push:b", RECORD));
  const otherSecret = randomBytes(32).toString("base64url");
  for (const secret of [SECRET, otherSecret, undefined]) {
    const storage = createPrivateStorage(ctx.storage, secret);
    await assert.rejects(storage.get("push:a"), /can't be opened/);
    await assert.rejects(storage.list({ prefix: "push:" }), /can't be opened/);
  }
  assert.throws(() => createPrivateStorage(ctx.storage, "short"), /32 bytes/);
});
