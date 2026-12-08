import type { TransactionRow } from '../types';

const PAGE_SIZE = 30;
type Cursor = [string | null, number];
type RankedRow = TransactionRow & { round_no?: number | null };

export function parseBillCursor(value: string): Cursor | null {
  try {
    const cursor = JSON.parse(value);
    if (Array.isArray(cursor) && cursor.length === 2 &&
        (typeof cursor[0] === 'string' || cursor[0] === null) &&
        Number.isSafeInteger(cursor[1]) && cursor[1] > 0) {
      return [cursor[0], cursor[1]];
    }
  } catch {
    // 客户端应原样回传上次响应中的游标。
  }
  return null;
}

function olderThan(cursor: Cursor | null) {
  if (!cursor) return { sql: '', bindings: [] as (string | number)[] };
  const [date, id] = cursor;
  if (date === null) return { sql: 'AND t.created_at IS NULL AND t.id < ?', bindings: [id] };
  return {
    sql: 'AND ((t.created_at, t.id) < (?, ?) OR t.created_at IS NULL)',
    bindings: [date, id]
  };
}

// 翻页的有效笔数限于游标之前，用于从后往前标出原始全房局号。
export function prepareBillCounts(db: D1Database, roomId: number, cursor: Cursor | null = null) {
  const older = olderThan(cursor);
  return db.prepare(`SELECT COUNT(*) AS total_count,
                    COUNT(CASE WHEN t.is_undone = 0 THEN 1 END) AS valid_count,
                    MAX(CASE WHEN t.is_undone = 0 THEN t.created_at END) AS last_valid_at
                    FROM transactions t WHERE t.room_id = ? ${older.sql}`).bind(roomId, ...older.bindings);
}

export function prepareBillRows(db: D1Database, roomId: number, cursor: Cursor | null = null, userId?: number) {
  const older = olderThan(cursor);
  const where = `FROM transactions t WHERE t.room_id = ? ${older.sql}`;
  // 筛选前按全房时间顺序编号，同一笔在总账单与个人账单中具有相同局号。
  const source = userId
    ? `SELECT * FROM (SELECT t.*, SUM(CASE WHEN t.is_undone = 0 THEN 1 ELSE 0 END)
         OVER (ORDER BY t.created_at, t.id ROWS UNBOUNDED PRECEDING) AS round_no ${where})
       WHERE from_user_id = ? OR to_user_id = ?`
    : `SELECT t.*, NULL AS round_no ${where}`;
  const bindings = [roomId, ...older.bindings];
  if (userId) bindings.push(userId, userId);
  return db.prepare(`WITH page AS (${source} ORDER BY created_at DESC, id DESC LIMIT ${PAGE_SIZE + 1})
    SELECT t.id, t.from_user_id, COALESCE(p.nickname, '玩家 #' || t.from_user_id) AS from_nickname,
           t.to_user_id, CASE WHEN t.to_user_id = 0 THEN '茶水金库'
                         ELSE COALESCE(q.nickname, '玩家 #' || t.to_user_id) END AS to_nickname,
           ROUND(t.amount, 2) AS amount, ROUND(t.tea_deducted, 2) AS tea_deducted, t.is_undone, t.created_at, t.round_no
    FROM page t LEFT JOIN users p ON p.id = t.from_user_id LEFT JOIN users q ON q.id = t.to_user_id
    ORDER BY t.created_at DESC, t.id DESC`).bind(...bindings);
}

export function formatBillPage(rows: RankedRow[], validCount: number) {
  let round = validCount;
  const transactions = rows.slice(0, PAGE_SIZE).map(row => {
    const number = row.is_undone === 1 ? null : (row.round_no ?? round);
    if (row.is_undone !== 1) round--;
    return { ...row, round_no: number };
  });
  const hasMore = rows.length > PAGE_SIZE;
  const last = transactions[transactions.length - 1];
  return {
    transactions,
    bill_page: {
      has_more: hasMore,
      next_cursor: hasMore ? JSON.stringify([last.created_at, last.id]) : null
    }
  };
}

export function preparePlayerBillTotals(db: D1Database, roomId: number) {
  return db.prepare(`SELECT user_id, SUM(counted) AS count,
           ROUND(SUM(income), 2) AS income, ROUND(SUM(expense), 2) AS expense,
           ROUND(SUM(income) - SUM(expense), 2) AS net
    FROM (
      SELECT from_user_id AS user_id, 1 AS counted, 0 AS income, amount AS expense
        FROM transactions WHERE room_id = ?1 AND is_undone = 0
      UNION ALL
      SELECT to_user_id, from_user_id <> to_user_id, amount - COALESCE(tea_deducted, 0), 0
        FROM transactions WHERE room_id = ?1 AND is_undone = 0 AND to_user_id > 0
    ) GROUP BY user_id`).bind(roomId);
}

export async function fetchBillPage(db: D1Database, roomId: number, viewerId: number, cursor: Cursor | null, userId?: number) {
  // 翻页时一并复核成员资格，版本、全局局号及所取记录都属于同一账本状态。
  const [access, entries, counts] = await db.batch<Record<string, unknown>>([
    db.prepare(`SELECT r.version, EXISTS(SELECT 1 FROM room_users WHERE room_id = r.id AND user_id = ?) AS is_member
                FROM rooms r WHERE r.id = ?`).bind(viewerId, roomId),
    prepareBillRows(db, roomId, cursor, userId),
    prepareBillCounts(db, roomId, cursor)
  ]);
  const room = access.results[0];
  if (!room) return { error: 404 as const };
  if (!room.is_member) return { error: 403 as const };
  return {
    version: Number(room.version),
    ...formatBillPage(entries.results as unknown as RankedRow[], Number(counts.results[0].valid_count))
  };
}
