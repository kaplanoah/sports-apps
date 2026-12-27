import { Buffer } from "node:buffer";
import { decryptText } from "./encryption.js";

// A record that names a person's device or holds what they wrote is stored encrypted, as
// { encrypted }, under a key only the Worker's STORE_KEY secret gives. This wraps a Durable
// Object's storage so its readers get each record as it was before that.

/** @param {any} value @returns {value is { encrypted: string }} */
const isEncryptedRecord = (value) => typeof value?.encrypted === "string";

/** @param {string | undefined} secret */
function readEncryptionKey(secret) {
  if (!secret) return null;
  const key = Buffer.from(secret, "base64url");
  if (key.length !== 32) throw new Error("STORE_KEY must be 32 bytes in base64url");
  return key;
}

/**
 * @param {any} storage A Durable Object's storage, or a transaction of it.
 * @param {string | undefined} secret The Worker's STORE_KEY.
 */
export function createPrivateStorage(storage, secret) {
  const encryptionKey = readEncryptionKey(secret);

  // A record that won't open is an error, never a missing one, so nothing replaces it.
  /** @param {string} key @param {any} value */
  function openRecord(key, value) {
    if (!isEncryptedRecord(value)) return value;
    const text = encryptionKey && decryptText(value.encrypted, encryptionKey, [key]);
    if (text === null) throw new Error("A stored record can't be opened with this STORE_KEY");
    return JSON.parse(text);
  }

  /** @param {any} source */
  const wrapStorage = (source) => ({
    /** @param {string} key */
    get: async (key) => openRecord(key, await source.get(key)),
    /** @param {object} options */
    list: async (options) =>
      new Map(
        [...(await source.list(options))].map(([key, value]) => [key, openRecord(key, value)]),
      ),
    /** @param {any[]} change */
    put: (...change) => source.put(...change),
    /** @param {string | string[]} keys */
    delete: (keys) => source.delete(keys),
    getAlarm: () => source.getAlarm(),
    /** @param {number} at */
    setAlarm: (at) => source.setAlarm(at),
    /** @template Result @param {(transaction: any) => Promise<Result>} work */
    transaction: (work) =>
      source.transaction((/** @type {any} */ transaction) => work(wrapStorage(transaction))),
  });

  return wrapStorage(storage);
}
