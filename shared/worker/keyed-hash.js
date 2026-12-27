/**
 * A text's HMAC-SHA-256 in hexadecimal, which nobody without the key can make or check a guess by.
 * @param {string} text
 * @param {Uint8Array<ArrayBuffer>} key
 */
export async function hashWithKey(text, key) {
  const hmacKey = await crypto.subtle.importKey(
    "raw",
    key,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign("HMAC", hmacKey, new TextEncoder().encode(text));
  return [...new Uint8Array(signature)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}
