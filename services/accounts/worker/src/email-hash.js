// An email is kept only as a keyed hash, so the store can tell an address already in use without
// holding it, and nobody holding the store can find it without the key.
import { hashWithKey } from "../../../../shared/worker/keyed-hash.js";

/** @param {string} email */
const normalizeEmail = (email) => email.trim().normalize("NFC").toLowerCase();

/**
 * @param {string} email
 * @param {string} key the EMAIL_KEY secret
 */
export const hashEmail = (email, key) =>
  hashWithKey(normalizeEmail(email), new TextEncoder().encode(key));
