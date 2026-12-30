export interface StickerEntry {
  userId: string;
  count: number;
  updatedAt: number;
  since?: number;
}

export interface StickerRecord {
  count: number;
  updatedAt: number;
  /**
   * When this count started from 0. A board record with the same `since` as an archived
   * entry still holds that season's points. Missing on records written before this field.
   */
  since?: number;
}

/**
 * Parse a stored KV value. Supports both the JSON format and legacy
 * plain-number values (which get updatedAt 0, i.e. oldest).
 */
function parseRecord(value: string | null): StickerRecord {
  if (!value) {
    return { count: 0, updatedAt: 0 };
  }
  try {
    const parsed = JSON.parse(value);
    if (typeof parsed === "object" && parsed !== null) {
      return {
        count: parsed.count || 0,
        updatedAt: parsed.updatedAt || 0,
        since: parsed.since,
      };
    }
    return { count: parsed || 0, updatedAt: 0 };
  } catch {
    return { count: parseInt(value, 10) || 0, updatedAt: 0 };
  }
}

/**
 * Get the raw record (count + updatedAt) for a single user.
 */
export async function getRecord(
  kv: KVNamespace,
  userId: string
): Promise<StickerRecord> {
  return parseRecord(await kv.get(userId));
}

/**
 * Add or remove stickers for a user. Count floors at 0.
 * Returns the new total.
 */
export async function updateStickers(
  kv: KVNamespace,
  userId: string,
  amount: number
): Promise<number> {
  const current = parseRecord(await kv.get(userId));
  const newCount = Math.max(0, current.count + amount);
  const since = current.count === 0 ? Date.now() : current.since;
  const write = () =>
    kv.put(userId, JSON.stringify({ count: newCount, updatedAt: Date.now(), since }));
  // KV refuses a second write to the same key within a second: wait, then try once more
  await write().catch(async () => {
    await new Promise((resolve) => setTimeout(resolve, 1100));
    await write();
  });
  return newCount;
}

/**
 * Get the sticker count for a single user.
 */
export async function getStickers(
  kv: KVNamespace,
  userId: string
): Promise<number> {
  return parseRecord(await kv.get(userId)).count;
}

/**
 * Get the full leaderboard sorted by sticker count (descending),
 * with ties broken by most recent update first.
 *
 * KV `list()` returns all keys. We read each value and sort.
 * For small-to-medium team sizes (< 1000 users) this is efficient enough.
 */
export async function getLeaderboard(
  kv: KVNamespace
): Promise<StickerEntry[]> {
  const entries: StickerEntry[] = [];
  let cursor: string | undefined;

  // Paginate through all keys
  do {
    const result = await kv.list({ cursor });
    // Read in parallel: Slack allows only 3 seconds to open the reset popup
    const records = await Promise.all(
      result.keys.map(async (key) => ({
        userId: key.name,
        ...parseRecord(await kv.get(key.name)),
      }))
    );
    entries.push(...records.filter((record) => record.count > 0));
    cursor = result.list_complete ? undefined : result.cursor;
  } while (cursor);

  // Sort descending by count; ties broken by most recent update first
  entries.sort((a, b) => b.count - a.count || b.updatedAt - a.updatedAt);

  return entries;
}
