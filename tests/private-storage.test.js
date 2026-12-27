import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { decryptText, encryptText } from "../shared/worker/encryption.js";
import { createPrivateStorage, hashPrivately } from "../shared/worker/private-storage.js";
import { createDurableObjectContext } from "./durable-object-context.js";
import { STORE_ENV, STORE_KEY, encryptRecord } from "./store-key.js";

const PREFIXES = ["push:"];
const RECORD = { endpoint: "https://push.example.com/device" };

test("encrypted text opens only with its key, in its place, unchanged", () => {
  const stored = encryptText("a report", STORE_KEY, ["payload:1"]);
  assert.ok(!stored.includes("a report"));
  assert.equal(decryptText(stored, STORE_KEY, ["payload:1"]), "a report");
  assert.equal(decryptText(stored, randomBytes(32), ["payload:1"]), null);
  assert.equal(decryptText(stored, STORE_KEY, ["payload:2"]), null);
  assert.equal(decryptText(`${stored.slice(0, -4)}AAAA`, STORE_KEY, ["payload:1"]), null);
  assert.equal(decryptText("a report", STORE_KEY, ["payload:1"]), null);
});

test("the same text is stored differently each time", () => {
  assert.notEqual(encryptText("a", STORE_KEY, ["x"]), encryptText("a", STORE_KEY, ["x"]));
});

test("private storage reads encrypted and plain records alike, in a transaction too", async () => {
  const { ctx } = createDurableObjectContext();
  await ctx.storage.put({ "push:a": encryptRecord("push:a", RECORD), "push:b": RECORD });
  const storage = createPrivateStorage(ctx.storage, STORE_ENV.STORE_KEY, PREFIXES);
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
  for (const secret of [STORE_ENV.STORE_KEY, otherSecret, undefined]) {
    const storage = createPrivateStorage(ctx.storage, secret, PREFIXES);
    await assert.rejects(storage.get("push:a"), /can't be opened/);
    await assert.rejects(storage.list({ prefix: "push:" }), /can't be opened/);
  }
  assert.throws(() => createPrivateStorage(ctx.storage, "short", PREFIXES), /32 bytes/);
});

test("private storage encrypts what it puts under a private key, one or many, and nothing else", async () => {
  const { ctx, stored } = createDurableObjectContext();
  const storage = createPrivateStorage(ctx.storage, STORE_ENV.STORE_KEY, PREFIXES);
  await storage.put("push:a", RECORD);
  await storage.put({ "push:b": RECORD, "season:a": RECORD });
  await storage.transaction((transaction) => transaction.put("push:c", RECORD));
  assert.deepEqual(stored.get("season:a"), RECORD);
  for (const key of ["push:a", "push:b", "push:c"]) {
    assert.deepEqual(Object.keys(stored.get(key)), ["encrypted"]);
    assert.deepEqual(await storage.get(key), RECORD);
  }
});

test("a private record is never stored without a key", async () => {
  const { ctx, stored } = createDurableObjectContext();
  const storage = createPrivateStorage(ctx.storage, undefined, PREFIXES);
  await assert.rejects(storage.put("push:a", RECORD), /STORE_KEY/);
  await storage.put("season:a", RECORD);
  assert.deepEqual([...stored.keys()], ["season:a"]);
});

test("records stored plain are encrypted once, and those already encrypted stay as they are", async () => {
  const { ctx, stored } = createDurableObjectContext();
  const encrypted = encryptRecord("push:a", RECORD);
  const plain = Object.fromEntries(
    Array.from({ length: 200 }, (_, index) => [`push:plain-${index}`, RECORD]),
  );
  for (const [key, value] of Object.entries({ "push:a": encrypted, "season:a": RECORD, ...plain }))
    stored.set(key, value);
  const storage = createPrivateStorage(ctx.storage, STORE_ENV.STORE_KEY, PREFIXES);
  await storage.encryptStoredRecords();
  assert.deepEqual(stored.get("push:a"), encrypted);
  assert.deepEqual(stored.get("season:a"), RECORD);
  for (const key of Object.keys(plain)) assert.ok(stored.get(key).encrypted, key);
  assert.deepEqual(await storage.get("push:plain-199"), RECORD);
});

test("a private hash is one text's under one key, and not its plain hash", async () => {
  const secret = STORE_ENV.STORE_KEY;
  const otherSecret = randomBytes(32).toString("base64url");
  const hash = await hashPrivately("192.0.2.1", secret);
  assert.match(hash, /^[0-9a-f]{64}$/);
  assert.equal(await hashPrivately("192.0.2.1", secret), hash);
  assert.notEqual(await hashPrivately("192.0.2.2", secret), hash);
  assert.notEqual(await hashPrivately("192.0.2.1", otherSecret), hash);
  assert.notEqual(createHash("sha256").update("192.0.2.1").digest("hex"), hash);
  await assert.rejects(hashPrivately("192.0.2.1", undefined), /STORE_KEY/);
});
