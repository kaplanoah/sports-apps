// A stand-in for a Durable Object's ctx: its key-value storage, one key or many at a time, its
// alarm, its accepted WebSockets, and the work it blocks every event behind.
function listStoredEntries(
  entries,
  {
    prefix = "",
    limit = undefined,
    startAfter = "",
    start = undefined,
    end = undefined,
    reverse = false,
  },
) {
  return new Map(
    [...entries]
      .filter(
        ([key]) =>
          key.startsWith(prefix) &&
          key > startAfter &&
          (start === undefined || key >= start) &&
          (end === undefined || key < end),
      )
      .sort(
        ([first], [second]) => (first < second ? -1 : first > second ? 1 : 0) * (reverse ? -1 : 1),
      )
      .slice(0, limit),
  );
}

// Cloudflare refuses a put or delete of more than 128 keys at once, so the fake does too.
const BATCH_KEY_LIMIT = 128;

function assertBatchSize(keys) {
  if (keys.length > BATCH_KEY_LIMIT) {
    throw new RangeError(`A batch names ${keys.length} keys, more than ${BATCH_KEY_LIMIT}.`);
  }
}

export function createDurableObjectContext() {
  const stored = new Map();
  const sockets = [];
  const blocked = [];
  const alarm = { at: null };
  let transactions = Promise.resolve();
  const ctx = {
    storage: {
      getAlarm: async () => alarm.at,
      setAlarm: async (at) => {
        alarm.at = at;
      },
      get: async (key) => structuredClone(stored.get(key)),
      put: async (keyOrEntries, value) => {
        const entries = typeof keyOrEntries === "string" ? { [keyOrEntries]: value } : keyOrEntries;
        assertBatchSize(Object.keys(entries));
        for (const [key, entry] of Object.entries(entries)) stored.set(key, structuredClone(entry));
      },
      delete: async (keyOrKeys) => {
        if (typeof keyOrKeys === "string") return stored.delete(keyOrKeys);
        assertBatchSize(keyOrKeys);
        return keyOrKeys.filter((key) => stored.delete(key)).length;
      },
      list: async (options) => listStoredEntries(stored, options),
      transaction: (callback) => {
        const pending = transactions.then(async () => {
          const changes = new Map();
          const removed = new Set();
          const transaction = {
            list: async (options) => {
              const entries = new Map([...stored, ...changes]);
              for (const key of removed) entries.delete(key);
              return listStoredEntries(entries, options);
            },
            get: async (key) =>
              structuredClone(
                removed.has(key)
                  ? undefined
                  : changes.has(key)
                    ? changes.get(key)
                    : stored.get(key),
              ),
            put: async (keyOrEntries, value) => {
              const entries =
                typeof keyOrEntries === "string" ? { [keyOrEntries]: value } : keyOrEntries;
              assertBatchSize(Object.keys(entries));
              for (const [key, entry] of Object.entries(entries)) {
                removed.delete(key);
                changes.set(key, structuredClone(entry));
              }
            },
            delete: async (keyOrKeys) => {
              const keys = typeof keyOrKeys === "string" ? [keyOrKeys] : keyOrKeys;
              assertBatchSize(keys);
              for (const key of keys) {
                changes.delete(key);
                removed.add(key);
              }
              const found = keys.filter((key) => stored.has(key)).length;
              return typeof keyOrKeys === "string" ? found > 0 : found;
            },
          };
          const result = await callback(transaction);
          for (const key of removed) stored.delete(key);
          for (const [key, value] of changes) stored.set(key, value);
          return result;
        });
        transactions = pending.catch(() => {});
        return pending;
      },
    },
    blockConcurrencyWhile: (callback) => {
      blocked.push(callback());
      return blocked.at(-1);
    },
    acceptWebSocket: (socket) => sockets.push(socket),
    getWebSockets: () => sockets,
  };
  return { ctx, stored, sockets, alarm, blocked };
}

/**
 * Moves the clock to the store's alarm and fires it, as Cloudflare does at that time.
 * @param {{ alarm: () => Promise<void> }} store
 * @param {ReturnType<typeof createDurableObjectContext>} context
 * @param {{ now: number }} clock
 */
export async function fireNextAlarm(store, context, clock) {
  clock.now = await context.ctx.storage.getAlarm();
  await store.alarm();
}
