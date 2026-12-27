import { randomBytes } from "node:crypto";
import { encryptText } from "../shared/worker/encryption.js";

/** The key a test's store keeps its private records under, and the environment that holds it. */
export const STORE_KEY = randomBytes(32);
export const STORE_ENV = { STORE_KEY: STORE_KEY.toString("base64url") };

/**
 * A record as a store keeps it encrypted.
 * @param {string} storageKey
 * @param {any} value
 */
export const encryptRecord = (storageKey, value) => ({
  encrypted: encryptText(JSON.stringify(value), STORE_KEY, [storageKey]),
});
