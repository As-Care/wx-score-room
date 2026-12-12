import { toCents } from '../../../miniprogram/shared/score.js';

// 同一批次先算分并更新玩家，再写流水。两步看到的房间状态、茶水余额和请求编号相同。
// 与小程序预览一致：分值按 0.01 分、比例按 0.01% 计算，扣除额四舍五入后再换回分值。
const scoreEntry = `
  WITH input(room_id, actor, payer, recipient, requested_cents, deduct_tea, request_id) AS (VALUES (?, ?, ?, ?, ?, ?, ?)),
  priced AS (
    SELECT i.*, MIN(i.requested_cents,
             MAX(0, ROUND(COALESCE(r.total_tea_money, 0) * 100) - ROUND(COALESCE(r.accumulated_tea_money, 0) * 100)),
             CASE WHEN i.recipient = 0 THEN i.requested_cents
                  WHEN i.deduct_tea = 0 THEN 0
                  WHEN r.tea_mode = 1 THEN ROUND(i.requested_cents * ROUND(COALESCE(r.tea_money_per_tx, 0) * 100) / 10000.0)
                  ELSE ROUND(COALESCE(r.tea_money_per_tx, 0) * 100) END) AS tea_cents
    FROM input i JOIN rooms r ON r.id = i.room_id
    JOIN room_users ru ON ru.room_id = r.id AND ru.user_id = i.payer
    JOIN users u ON u.id = ru.user_id
    WHERE r.status = 0 AND (i.payer = i.actor OR (r.owner_id = i.actor AND u.is_guest = 1))
      AND (i.recipient <> 0 OR r.total_tea_money > 0)
      AND (i.request_id IS NULL OR NOT EXISTS (
        SELECT 1 FROM transactions t
        WHERE t.room_id = i.room_id AND t.request_actor_id = i.actor AND t.request_id = i.request_id
      ))
      AND (i.recipient = 0 OR EXISTS (
        SELECT 1 FROM room_users WHERE room_id = r.id AND user_id = i.recipient
      ))
  ), entry AS (
    SELECT room_id, actor, payer, recipient, request_id,
           (CASE WHEN recipient = 0 THEN tea_cents ELSE requested_cents END) / 100.0 AS amount,
           tea_cents / 100.0 AS tea_deducted
    FROM priced WHERE recipient <> 0 OR tea_cents > 0
  )`;

const undoEntry = `
  WITH entry AS (
    SELECT t.id, t.room_id, t.from_user_id AS payer, t.to_user_id AS recipient,
           ROUND(t.amount, 2) AS amount, ROUND(COALESCE(t.tea_deducted, 0), 2) AS tea_deducted
    FROM transactions t JOIN rooms r ON r.id = t.room_id
    WHERE t.id = ?1 AND r.id = ?2 AND r.status = 0 AND t.is_undone = 0
      AND (CASE WHEN t.to_user_id = 0 THEN t.from_user_id ELSE t.to_user_id END) = ?3
      AND EXISTS (SELECT 1 FROM room_users WHERE room_id = r.id AND user_id = t.from_user_id)
      AND (t.to_user_id = 0 OR EXISTS (SELECT 1 FROM room_users WHERE room_id = r.id AND user_id = t.to_user_id))
  )`;

function updatePlayerScores(direction: 1 | -1): string {
  return `UPDATE room_users
          SET score = ROUND(COALESCE(score, 0) + ${direction} * CASE WHEN user_id = entry.payer THEN -entry.amount
                                            ELSE ROUND(entry.amount - entry.tea_deducted, 2) END, 2),
              bill_count = bill_count + ${direction},
              expense_cents = expense_cents + ${direction} * CASE WHEN user_id = entry.payer THEN ROUND(entry.amount * 100) ELSE 0 END,
              income_cents = income_cents + ${direction} * CASE WHEN user_id = entry.recipient THEN ROUND((entry.amount - entry.tea_deducted) * 100) ELSE 0 END
          FROM entry WHERE room_users.room_id = entry.room_id
            AND (user_id = entry.payer OR (entry.recipient <> 0 AND user_id = entry.recipient))`;
}

export async function recordScore(
  db: D1Database, roomId: number, actor: number, payer: number, recipient: number, amount: number, deductTea: boolean,
  requestId: string | null
): Promise<'recorded' | 'replayed' | 'conflict' | 'rejected'> {
  // 纯茶水的实际扣款可能小于申请金额，重试必须比对原始记分内容。
  const payload = requestId === null ? null : JSON.stringify([payer, recipient, amount, recipient !== 0 && deductTea]);
  const prepare = (sql: string, ...extra: (string | null)[]) => db.prepare(`${scoreEntry} ${sql}`)
    .bind(roomId, actor, payer, recipient, toCents(amount), Number(deductTea), requestId, ...extra);
  const statements = [];
  if (recipient === 0) {
    statements.push(prepare(
      "INSERT OR IGNORE INTO users (id, openid, nickname, avatar_url, status) SELECT 0, 'system_tea_vault', '茶水金库', '', 1 FROM entry"
    ));
  }
  statements.push(
    prepare(updatePlayerScores(1)),
    prepare(`INSERT INTO transactions (room_id, from_user_id, to_user_id, amount, tea_deducted, is_undone,
                                      request_id, request_actor_id, request_payload)
             SELECT room_id, payer, recipient, amount, tea_deducted, 0,
                    request_id, CASE WHEN request_id IS NOT NULL THEN actor END, ? FROM entry`, payload),
    // 紧跟 INSERT：只有本批次新增了一行，才能用这行已落账的茶水更新房间一次。
    db.prepare(`UPDATE rooms SET accumulated_tea_money = ROUND(COALESCE(accumulated_tea_money, 0) + t.tea_deducted, 2),
                               bill_count = bill_count + 1, valid_bill_count = valid_bill_count + 1,
                               version = version + 1 FROM transactions t
                WHERE changes() = 1 AND t.id = last_insert_rowid() AND rooms.id = t.room_id`)
  );
  const results = await db.batch(statements);
  if (results[results.length - 1].meta.changes === 1) return 'recorded';
  if (requestId !== null) {
    const previous = await db.prepare(`SELECT request_payload FROM transactions
      WHERE room_id = ? AND request_actor_id = ? AND request_id = ?`)
      .bind(roomId, actor, requestId).first<{ request_payload: string }>();
    if (previous) return previous.request_payload === payload ? 'replayed' : 'conflict';
  }
  return 'rejected';
}

export async function undoScore(db: D1Database, roomId: number, transactionId: number, actor: number): Promise<boolean> {
  const prepare = (sql: string) => db.prepare(`${undoEntry} ${sql}`).bind(transactionId, roomId, actor);
  const [, , marked] = await db.batch([
    prepare(updatePlayerScores(-1)),
    prepare(`UPDATE rooms SET accumulated_tea_money = MAX(0, ROUND(COALESCE(accumulated_tea_money, 0) - entry.tea_deducted, 2)),
                              valid_bill_count = valid_bill_count - 1, version = version + 1 FROM entry WHERE rooms.id = entry.room_id`),
    prepare('UPDATE transactions SET is_undone = 1 WHERE id IN (SELECT id FROM entry) AND is_undone = 0')
  ]);
  return marked.meta.changes === 1;
}
