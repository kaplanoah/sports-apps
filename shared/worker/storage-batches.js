// Writing and deleting more keys than a Durable Object's storage takes in one call, a batch at a time.

/** The most keys a Durable Object's storage puts or deletes in one call. */
export const STORAGE_BATCH_KEYS = 128;

/**
 * Deletes every key, a batch at a time.
 * @param {{ delete: (keys: string[]) => Promise<unknown> }} storage a store's storage or transaction
 * @param {string[]} keys
 */
export async function deleteInBatches(storage, keys) {
  for (let start = 0; start < keys.length; start += STORAGE_BATCH_KEYS)
    await storage.delete(keys.slice(start, start + STORAGE_BATCH_KEYS));
}

/**
 * Puts every entry, a batch at a time.
 * @param {{ put: (entries: Record<string, any>) => Promise<unknown> }} storage a store's storage or
 *   transaction
 * @param {[string, any][]} entries
 */
export async function putInBatches(storage, entries) {
  for (let start = 0; start < entries.length; start += STORAGE_BATCH_KEYS)
    await storage.put(Object.fromEntries(entries.slice(start, start + STORAGE_BATCH_KEYS)));
}
