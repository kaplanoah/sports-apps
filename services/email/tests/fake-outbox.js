import assert from "node:assert/strict";
import { STORAGE_BATCH_KEYS } from "../../../shared/worker/storage-batches.js";
import { STORE_ENV } from "../../../tests/store-key.js";
import { EmailOutbox } from "../worker/src/outbox.js";

/** @param {any} submission */
export function createTestOutbox(submission) {
  const values = new Map();
  const clock = { now: 1000000 };
  const calls = [];
  let alarm = null;
  let provider = async () => Response.json({ id: "provider-id" });
  let rejectedWrites = false;
  let rejectedAlarms = false;
  const storage = {
    get: async (key) => structuredClone(values.get(key)),
    put: async (keyOrEntries, value) => {
      if (rejectedWrites) throw new Error("storage-full");
      const entries = typeof keyOrEntries === "string" ? { [keyOrEntries]: value } : keyOrEntries;
      for (const [key, entry] of Object.entries(entries)) {
        assert.ok(new TextEncoder().encode(JSON.stringify(entry)).byteLength < 128 * 1024);
        values.set(key, structuredClone(entry));
      }
    },
    delete: async (keys) => {
      if (Array.isArray(keys))
        assert.ok(keys.length <= STORAGE_BATCH_KEYS, "a delete takes at most a batch of keys");
      for (const key of Array.isArray(keys) ? keys : [keys]) values.delete(key);
    },
    list: async ({ prefix, startAfter = "", limit = Infinity }) =>
      new Map(
        [...values]
          .filter(([key]) => key.startsWith(prefix) && key > startAfter)
          .sort()
          .slice(0, limit)
          .map(([key, value]) => [key, structuredClone(value)]),
      ),
    getAlarm: async () => alarm,
    setAlarm: async (at) => {
      if (rejectedAlarms) throw new Error("alarm-failed");
      alarm = at;
    },
    transaction: async (work) => {
      const before = structuredClone(values);
      const beforeAlarm = alarm;
      try {
        return await work(storage);
      } catch (error) {
        values.clear();
        for (const [key, value] of before) values.set(key, value);
        alarm = beforeAlarm;
        throw error;
      }
    },
  };
  let previous = Promise.resolve();
  const ctx = {
    storage,
    blockConcurrencyWhile: (work) => {
      const next = previous.then(work);
      previous = next.catch(() => {});
      return next;
    },
  };
  const env = {
    CONTACT_FROM: "reports@example.com",
    CONTACT_TO: "owner@example.com",
    CONTACT_MAIL_KEY: "key",
    ...STORE_ENV,
  };
  const options = {
    now: () => clock.now,
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return provider();
    },
  };
  const outbox = new EmailOutbox(ctx, env, options);
  const submit = (report = submission, sender = "hashed-sender") =>
    outbox.fetch(
      new Request("https://contact/submit", {
        method: "POST",
        body: JSON.stringify({ submission: report, sender }),
      }),
    );
  const wake = async () => {
    clock.now = Math.max(clock.now, alarm);
    alarm = null;
    await outbox.alarm();
  };
  return {
    values,
    calls,
    clock,
    ctx,
    env,
    options,
    outbox,
    submit,
    wake,
    setProvider: (next) => {
      provider = next;
    },
    rejectWrites: () => {
      rejectedWrites = true;
    },
    rejectAlarms: () => {
      rejectedAlarms = true;
    },
  };
}
