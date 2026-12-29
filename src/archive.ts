import { getRecord } from "./stickers";
import type { StickerEntry } from "./stickers";

/** Value JSON lưu ở ARCHIVE, key = closedAt. */
export interface SeasonRecord {
  closedAt: string; // "YYYY-MM-DDTHH:mm:ss+07:00", bằng đúng key KV
  closedBy: string; // Slack user ID người chốt (user_id của payload)
  clearedAt: string | null; // cùng định dạng closedAt; null = chưa chắc đã xoá xong điểm trên bảng
  restoredAt: string | null; // cùng định dạng closedAt; null = chưa hoàn tác
  restoredBy: string | null; // Slack user ID người hoàn tác
  entries: StickerEntry[]; // xếp hạng sẵn đúng thứ tự getLeaderboard
}

/** Mùa chưa hoàn tác, kèm số mùa. */
export interface Season extends SeasonRecord {
  number: number; // 1..n theo thứ tự key tăng dần, chỉ đếm mùa chưa hoàn tác
}

/** "YYYY-MM-DDTHH:mm:ss+07:00" (giờ VN, UTC+7). */
export function vnTimestamp(now: Date = new Date()): string {
  return (
    new Date(now.getTime() + 7 * 3600 * 1000).toISOString().slice(0, 19) +
    "+07:00"
  );
}

/**
 * Read every season record (including restored ones) in KV key order.
 * A key whose value is not valid JSON is skipped so one bad value
 * does not break the whole listing.
 */
async function listAllRecords(archive: KVNamespace): Promise<SeasonRecord[]> {
  const records: SeasonRecord[] = [];
  let cursor: string | undefined;

  do {
    const result = await archive.list({ cursor });
    for (const key of result.keys) {
      const value = await archive.get(key.name);
      if (!value) {
        continue;
      }
      try {
        records.push(JSON.parse(value) as SeasonRecord);
      } catch (error) {
        console.error(`Skipping unreadable archive key ${key.name}`, error);
      }
    }
    cursor = result.list_complete ? undefined : result.cursor;
  } while (cursor);

  return records;
}

/** Mọi mùa CHƯA hoàn tác, cũ → mới, number = index + 1. */
export async function listActiveSeasons(
  archive: KVNamespace
): Promise<Season[]> {
  const records = await listAllRecords(archive);
  return records
    .filter((record) => record.restoredAt === null)
    .map((record, index) => ({ ...record, number: index + 1 }));
}

/** Mùa chưa hoàn tác mới nhất, hoặc null. */
export async function getLatestActiveSeason(
  archive: KVNamespace
): Promise<Season | null> {
  const seasons = await listActiveSeasons(archive);
  return seasons.length > 0 ? seasons[seasons.length - 1] : null;
}

/** Mùa số n (theo listActiveSeasons), hoặc null. */
export async function getSeasonByNumber(
  archive: KVNamespace,
  n: number
): Promise<Season | null> {
  const seasons = await listActiveSeasons(archive);
  return seasons.find((season) => season.number === n) ?? null;
}

/**
 * Ghi cờ clearedAt. KV giới hạn 1 lần ghi/giây trên cùng một key, nên lỗi thì chờ rồi ghi lại một lần;
 * vẫn lỗi thì chỉ log: điểm đã xoá xong.
 * Mỗi lần ghi đều đọc lại trước để không đè mất restoredAt nếu có người vừa hoàn tác.
 */
async function markCleared(
  archive: KVNamespace,
  closedAt: string,
  clearedAt: string
): Promise<void> {
  const write = async (): Promise<void> => {
    const stored = await archive.get(closedAt);
    if (stored === null) {
      return;
    }
    await archive.put(closedAt, JSON.stringify({ ...JSON.parse(stored), clearedAt }));
  };

  try {
    await write().catch(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1100));
      await write();
    });
  } catch (error) {
    console.error(`Failed to mark season as cleared: ${closedAt}`, error);
  }
}

/**
 * Xoá nốt điểm của một mùa mà lần chốt trước xoá dở. Điểm sót = record trên bảng còn cùng `since`
 * với entry đã lưu. Phần cho thêm sau khi chốt được giữ lại dưới `since` mới để không bị trừ lần nữa.
 * Trả về false nếu bảng không còn điểm sót nào.
 */
async function clearLeftovers(
  leaderboard: KVNamespace,
  saved: StickerEntry[],
  board: StickerEntry[]
): Promise<boolean> {
  const onBoard = new Map(board.map((entry) => [entry.userId, entry]));
  let found = false;

  for (const entry of saved) {
    const current = onBoard.get(entry.userId);
    if (!current || current.since !== entry.since) {
      continue;
    }
    found = true;
    const count = current.count - entry.count;
    if (count > 0) {
      await leaderboard.put(
        entry.userId,
        JSON.stringify({ count, updatedAt: current.updatedAt, since: Date.now() })
      );
    } else {
      await leaderboard.delete(entry.userId);
    }
  }

  return found;
}

/**
 * Chốt mùa với entries đã đọc sẵn (caller đã getLeaderboard, entries không rỗng).
 * Thứ tự bắt buộc: đếm số mùa TRƯỚC khi ghi (list có độ trễ) → key đã tồn tại thì throw
 * → put archive → get lại, không thấy thì throw → CHỈ SAU ĐÓ mới xoá điểm trên leaderboard.
 * Mùa mới nhất chưa có clearedAt mà bảng còn điểm sót của nó: chỉ xoá nốt và trả về mùa đó,
 * không tạo mùa mới.
 */
export async function closeSeason(
  leaderboard: KVNamespace,
  archive: KVNamespace,
  closedBy: string,
  entries: StickerEntry[],
  now: Date = new Date()
): Promise<Season> {
  if (entries.length === 0) {
    throw new Error("Cannot close a season with an empty leaderboard");
  }

  const activeSeasons = await listActiveSeasons(archive);
  const latest = activeSeasons[activeSeasons.length - 1];
  if (
    latest &&
    latest.clearedAt === null &&
    (await clearLeftovers(leaderboard, latest.entries, entries))
  ) {
    await markCleared(archive, latest.closedAt, vnTimestamp(now));
    return latest;
  }

  if (latest && JSON.stringify(latest.entries) === JSON.stringify(entries)) {
    throw new Error(`Board already closed as season #${latest.number}: ${latest.closedAt}`);
  }

  const number = activeSeasons.length + 1;
  const closedAt = vnTimestamp(now);

  if ((await archive.get(closedAt)) !== null) {
    throw new Error(`Archive key already exists: ${closedAt}`);
  }

  const record: SeasonRecord = {
    closedAt,
    closedBy,
    clearedAt: null,
    restoredAt: null,
    restoredBy: null,
    entries,
  };
  await archive.put(closedAt, JSON.stringify(record));

  if ((await archive.get(closedAt)) === null) {
    throw new Error(`Archive key not found after write: ${closedAt}`);
  }

  for (const entry of entries) {
    await leaderboard.delete(entry.userId);
  }
  await markCleared(archive, closedAt, closedAt);

  return { ...record, number };
}

/**
 * Hoàn tác một mùa (caller truyền kết quả getLatestActiveSeason).
 * Đọc lại key ngay đầu hàm: không có hoặc đã hoàn tác → throw (chặn cộng 2 lần).
 * Đánh dấu restoredAt/restoredBy trên key archive TRƯỚC (đọc lại để xác nhận), rồi mới cộng điểm
 * từng entry vào leaderboard: lỗi giữa vòng chỉ làm thiếu điểm (cộng tay được), không cộng gấp đôi.
 * User còn điểm sót của mùa này (lần chốt xoá dở) thì giữ nguyên điểm hiện tại, không cộng thêm.
 * Không bao giờ xoá key archive.
 */
export async function restoreSeason(
  leaderboard: KVNamespace,
  archive: KVNamespace,
  season: Season,
  restoredBy: string,
  now: Date = new Date()
): Promise<Season> {
  const stored = await archive.get(season.closedAt);
  if (stored === null) {
    throw new Error(`Archive key not found: ${season.closedAt}`);
  }
  const record = JSON.parse(stored) as SeasonRecord;
  if (record.restoredAt !== null) {
    throw new Error(`Season already restored: ${season.closedAt}`);
  }

  const restored: SeasonRecord = {
    ...record,
    restoredAt: vnTimestamp(now),
    restoredBy,
  };
  await archive.put(season.closedAt, JSON.stringify(restored));

  const confirmed = await archive.get(season.closedAt);
  if (confirmed === null || (JSON.parse(confirmed) as SeasonRecord).restoredAt === null) {
    throw new Error(`Restore mark not found after write: ${season.closedAt}`);
  }

  for (const entry of record.entries) {
    const current = await getRecord(leaderboard, entry.userId);
    // count > 0: không có key thì `since` cũng undefined như record cũ, không phải điểm sót.
    const isLeftover = current.count > 0 && current.since === entry.since;
    // Vẫn put khi là điểm sót: get có thể trả giá trị cũ của key vừa xoá.
    await leaderboard.put(
      entry.userId,
      JSON.stringify({
        count: isLeftover ? current.count : entry.count + current.count,
        updatedAt: Math.max(entry.updatedAt, current.updatedAt),
        since: Date.now(),
      })
    );
  }

  return { ...restored, number: season.number };
}
