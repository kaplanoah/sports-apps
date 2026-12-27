import { Buffer } from "node:buffer";
import { hkdfSync } from "node:crypto";
import { decryptText, encryptText } from "./encryption.js";
import { hashWithKey } from "./keyed-hash.js";
import { STORAGE_BATCH_KEYS } from "./storage-batches.js";

// Keeps each private record of a Durable Object's storage as { encrypted }, under the key the
// Worker's STORE_KEY secret gives and tied to its storage key, while its readers and writers see
// the record itself. Any other value is kept as it is.

const KEY_BYTES = 32;

/** @param {any} value @returns {value is { encrypted: string }} */
const isEncryptedRecord = (value) => typeof value?.encrypted === "string";

/** @param {string | undefined} secret */
function readStoreKey(secret) {
  if (!secret) return null;
  const key = Buffer.from(secret, "base64url");
  if (key.length !== KEY_BYTES) throw new Error("STORE_KEY must be 32 bytes in base64url");
  return key;
}

/**
 * A text's hash that only the Worker can make, so nobody finds the text by hashing guesses.
 * @param {string} text
 * @param {string} secret The Worker's STORE_KEY.
 */
export async function hashPrivately(text, secret) {
  const storeKey = readStoreKey(secret);
  if (!storeKey) throw new Error("A private hash needs the STORE_KEY secret");
  const hashKey = hkdfSync("sha256", storeKey, "", "private hash", KEY_BYTES);
  return hashWithKey(text, new Uint8Array(hashKey));
}

/**
 * @param {any} storage A Durable Object's storage.
 * @param {string | undefined} secret The Worker's STORE_KEY.
 * @param {string[]} privatePrefixes What the keys of the records kept encrypted start with.
 */
export function createPrivateStorage(storage, secret, privatePrefixes) {
  const storeKey = readStoreKey(secret);

  // A record that won't open is an error, never a missing one, so nothing replaces it.
  /** @param {string} key @param {any} value */
  function openRecord(key, value) {
    if (!isEncryptedRecord(value)) return value;
    const text = storeKey && decryptText(value.encrypted, storeKey, [key]);
    if (text === null) throw new Error("A stored record can't be opened with this STORE_KEY");
    return JSON.parse(text);
  }

  /** @param {string} key @param {any} value */
  function sealRecord(key, value) {
    if (!privatePrefixes.some((prefix) => key.startsWith(prefix))) return value;
    if (!storeKey) throw new Error("A private record needs the STORE_KEY secret");
    return { encrypted: encryptText(JSON.stringify(value), storeKey, [key]) };
  }

  /** @param {Record<string, any>} entries */
  const sealEntries = (entries) =>
    Object.fromEntries(
      Object.entries(entries).map(([key, value]) => [key, sealRecord(key, value)]),
    );

  /** @param {any} source */
  const wrapStorage = (source) => ({
    /** @param {string} key */
    get: async (key) => openRecord(key, await source.get(key)),
    /** @param {object} options */
    list: async (options) =>
      new Map(
        [...(await source.list(options))].map(([key, value]) => [key, openRecord(key, value)]),
      ),
    /** @param {string | Record<string, any>} keyOrEntries @param {any} [value] */
    put: async (keyOrEntries, value) =>
      typeof keyOrEntries === "string"
        ? source.put(keyOrEntries, sealRecord(keyOrEntries, value))
        : source.put(sealEntries(keyOrEntries)),
    /** @param {string | string[]} keys */
    delete: (keys) => source.delete(keys),
    getAlarm: () => source.getAlarm(),
    /** @param {number} at */
    setAlarm: (at) => source.setAlarm(at),
    /** @template Result @param {(transaction: any) => Promise<Result>} work */
    transaction: (work) =>
      source.transaction((/** @type {any} */ transaction) => work(wrapStorage(transaction))),
  });

  // One batch at a time, so the store never holds every waiting report in memory.
  /** @param {string} prefix */
  async function encryptPlainRecords(prefix) {
    let startAfter;
    for (;;) {
      const page = await storage.list({ prefix, startAfter, limit: STORAGE_BATCH_KEYS });
      const plain = [...page].filter(([, value]) => !isEncryptedRecord(value));
      if (plain.length) await storage.put(sealEntries(Object.fromEntries(plain)));
      if (page.size < STORAGE_BATCH_KEYS) return;
      startAfter = [...page.keys()].at(-1);
    }
  }

  return {
    ...wrapStorage(storage),
    /** Encrypts each private record a version from before encryption stored. */
    async encryptStoredRecords() {
      for (const prefix of privatePrefixes) await encryptPlainRecords(prefix);
    },
  };
}
