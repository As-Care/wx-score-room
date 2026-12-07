import type { Bindings, RoomPlayerRow, RoomRow, TransactionRow } from '../types';
import { roundScore } from '../utils/math';

export interface RoomFullState {
  room: RoomRow;
  players: RoomPlayerRow[];
  transactions: TransactionRow[];
  teaProgress: number;
}

export interface SystemConfigMap {
  announcement: string;
  max_active_rooms: string;
  maintenance_mode: string;
  single_room_expire_minutes: string;
  multi_room_auto_settle_minutes: string;
}

export const DEFAULT_ASSET_BASE = 'https://score-room.carelife.top';
export const DEFAULT_SINGLE_ROOM_EXPIRE_MINUTES = 30;
export const DEFAULT_MULTI_ROOM_AUTO_SETTLE_MINUTES = 60;

export function getPublicAssetBase(env: Bindings): string {
  return (env.PUBLIC_ASSET_BASE || DEFAULT_ASSET_BASE).replace(/\/$/, '');
}

/**
 * 解析房间自动化超时配置（带安全上下限兜底）
 */
export function parseTimeoutMinutes(configs: SystemConfigMap): {
  singleExpireMinutes: number;
  multiAutoSettleMinutes: number;
} {
  const rawSingle = parseInt(configs.single_room_expire_minutes || String(DEFAULT_SINGLE_ROOM_EXPIRE_MINUTES), 10);
  const rawMulti = parseInt(
    configs.multi_room_auto_settle_minutes || String(DEFAULT_MULTI_ROOM_AUTO_SETTLE_MINUTES),
    10
  );

  const singleExpireMinutes =
    Number.isInteger(rawSingle) && rawSingle >= 5 && rawSingle <= 1440
      ? rawSingle
      : DEFAULT_SINGLE_ROOM_EXPIRE_MINUTES;

  const multiAutoSettleMinutes =
    Number.isInteger(rawMulti) && rawMulti >= 10 && rawMulti <= 1440
      ? rawMulti
      : DEFAULT_MULTI_ROOM_AUTO_SETTLE_MINUTES;

  return { singleExpireMinutes, multiAutoSettleMinutes };
}

/**
 * 统一读取系统配置
 */
export async function getSystemConfigs(db: D1Database): Promise<SystemConfigMap> {
  const res = await db.prepare('SELECT key, value FROM system_configs').all<{ key: string; value: string }>();
  const configs: SystemConfigMap = {
    announcement: '',
    max_active_rooms: '5',
    maintenance_mode: '0',
    single_room_expire_minutes: String(DEFAULT_SINGLE_ROOM_EXPIRE_MINUTES),
    multi_room_auto_settle_minutes: String(DEFAULT_MULTI_ROOM_AUTO_SETTLE_MINUTES)
  };

  for (const row of res.results || []) {
    if (
      row.key === 'announcement' ||
      row.key === 'max_active_rooms' ||
      row.key === 'maintenance_mode' ||
      row.key === 'single_room_expire_minutes' ||
      row.key === 'multi_room_auto_settle_minutes'
    ) {
      configs[row.key] = row.value ?? '';
    }
  }
  return configs;
}

/**
 * 级联删除房间及其流水、成员关系，以及仅属于该房间的虚拟游客账号
 */
export async function deleteRoomCascade(db: D1Database, roomId: number): Promise<void> {
  await db.batch([
    db.prepare('DELETE FROM transactions WHERE room_id = ?').bind(roomId),
    db.prepare('DELETE FROM room_users WHERE room_id = ?').bind(roomId),
    db.prepare('DELETE FROM rooms WHERE id = ?').bind(roomId),
    db
      .prepare("DELETE FROM users WHERE COALESCE(is_guest, 0) = 1 AND openid LIKE ?")
      .bind(`guest_r${roomId}_%`)
  ]);
}

/**
 * 统一拉取房间完整快照（供 poll 与 WebSocket 广播复用）
 */
export async function fetchRoomFullState(db: D1Database, roomId: number): Promise<RoomFullState | null> {
  const room = await db
    .prepare('SELECT * FROM rooms WHERE id = ?')
    .bind(roomId)
    .first<RoomRow>();

  if (!room) return null;

  room.total_tea_money = roundScore(room.total_tea_money);
  room.tea_money_per_tx = roundScore(room.tea_money_per_tx);
  room.accumulated_tea_money = roundScore(room.accumulated_tea_money);

  const [playersRes, txRes] = await Promise.all([
    db
      .prepare(
        `SELECT ru.user_id, u.nickname, u.avatar_url, ROUND(ru.score, 2) as score,
                COALESCE(u.is_guest, 0) as is_guest,
                CASE WHEN EXISTS (
                  SELECT 1 FROM transactions t
                  WHERE t.room_id = ru.room_id
                    AND t.is_undone = 0
                    AND (t.from_user_id = ru.user_id OR t.to_user_id = ru.user_id)
                ) THEN 1 ELSE 0 END as has_tx
         FROM room_users ru
         JOIN users u ON ru.user_id = u.id
         WHERE ru.room_id = ?
         ORDER BY ru.joined_at ASC`
      )
      .bind(roomId)
      .all<RoomPlayerRow>(),
    db
      .prepare(
        `SELECT t.id, t.from_user_id, u1.nickname as from_nickname,
                t.to_user_id, COALESCE(u2.nickname, '茶水金库') as to_nickname,
                ROUND(t.amount, 2) as amount, ROUND(t.tea_deducted, 2) as tea_deducted,
                t.is_undone, t.created_at
         FROM transactions t
         JOIN users u1 ON t.from_user_id = u1.id
         LEFT JOIN users u2 ON t.to_user_id = u2.id
         WHERE t.room_id = ?
         ORDER BY t.id DESC`
      )
      .bind(roomId)
      .all<TransactionRow>()
  ]);

  let teaProgress = 0;
  if (room.total_tea_money > 0) {
    teaProgress = Math.min(100, Math.floor((room.accumulated_tea_money / room.total_tea_money) * 100));
  }

  return {
    room,
    players: playersRes.results || [],
    transactions: txRes.results || [],
    teaProgress
  };
}

/**
 * 广播房间状态更新给所有在线玩家
 */
export async function broadcastRoomUpdate(
  roomId: number,
  db: D1Database,
  roomDoNamespace: DurableObjectNamespace
): Promise<void> {
  try {
    if (!Number.isInteger(roomId) || roomId <= 0) return;

    const state = await fetchRoomFullState(db, roomId);
    if (!state) return;

    const payload = {
      type: 'update',
      ...state
    };

    const id = roomDoNamespace.idFromName(String(roomId));
    const stub = roomDoNamespace.get(id);
    await stub.fetch(
      new Request('https://do/broadcast', {
        method: 'POST',
        body: JSON.stringify(payload)
      })
    );
  } catch (err) {
    console.error('[broadcastRoomUpdate] 实时广播通知失败:', err);
  }
}

/**
 * 清理超过系统配置时长（默认 30 分钟）且只有 <= 1 人的空置房间
 */
export async function cleanupExpiredRooms(db: D1Database): Promise<{ deletedCount: number; roomIds: number[] }> {
  try {
    const configs = await getSystemConfigs(db);
    const { singleExpireMinutes } = parseTimeoutMinutes(configs);
    const modifier = `-${singleExpireMinutes} minutes`;

    const expiredRooms = await db
      .prepare(
        `SELECT id FROM rooms
         WHERE status = 0
           AND created_at < datetime('now', ?)
           AND (SELECT COUNT(1) FROM room_users ru WHERE ru.room_id = rooms.id) <= 1`
      )
      .bind(modifier)
      .all<{ id: number }>();

    const results = expiredRooms.results || [];
    if (results.length === 0) {
      return { deletedCount: 0, roomIds: [] };
    }

    const roomIds = results.map((r) => r.id);
    const statements: D1PreparedStatement[] = [];
    for (const roomId of roomIds) {
      statements.push(
        db.prepare('DELETE FROM transactions WHERE room_id = ?').bind(roomId),
        db.prepare('DELETE FROM room_users WHERE room_id = ?').bind(roomId),
        db.prepare('DELETE FROM rooms WHERE id = ?').bind(roomId),
        db
          .prepare("DELETE FROM users WHERE COALESCE(is_guest, 0) = 1 AND openid LIKE ?")
          .bind(`guest_r${roomId}_%`)
      );
    }
    await db.batch(statements);
    console.log(`[Cleanup] 成功清理 ${roomIds.length} 个超时（>${singleExpireMinutes}分钟）单人无效房间`);
    return { deletedCount: roomIds.length, roomIds };
  } catch (err) {
    console.error('[Cleanup] 清理超时房间出错:', err);
    throw err;
  }
}

/**
 * 超时不活跃多人房间处理（默认 60 分钟）：
 * - 产生过有效流水的房间：自动结算并推送通知
 * - 0 有效流水的空局：直接清理删除，不留无效空记录
 */
export async function autoSettleInactiveRooms(
  db: D1Database,
  roomDoNamespace?: DurableObjectNamespace
): Promise<void> {
  try {
    const configs = await getSystemConfigs(db);
    const { multiAutoSettleMinutes } = parseTimeoutMinutes(configs);
    const modifier = `-${multiAutoSettleMinutes} minutes`;

    const inactiveRooms = await db
      .prepare(
        `SELECT id,
                (SELECT COUNT(1) FROM transactions t WHERE t.room_id = rooms.id AND t.is_undone = 0) as valid_tx_count
         FROM rooms
         WHERE status = 0
           AND (SELECT COUNT(1) FROM room_users ru WHERE ru.room_id = rooms.id) > 1
           AND datetime(COALESCE(
             (SELECT MAX(created_at) FROM transactions WHERE room_id = rooms.id AND is_undone = 0),
             created_at
           )) < datetime('now', ?)`
      )
      .bind(modifier)
      .all<{ id: number; valid_tx_count: number }>();

    const results = inactiveRooms.results || [];
    for (const r of results) {
      if ((r.valid_tx_count || 0) === 0) {
        await deleteRoomCascade(db, r.id);
        console.log(`[Auto Cleanup] 已自动删除超时无流水的多人空房 ID: ${r.id}`);
        continue;
      }

      const updateRes = await db
        .prepare('UPDATE rooms SET status = 1, version = version + 1 WHERE id = ? AND status = 0')
        .bind(r.id)
        .run();

      if (updateRes.meta.changes > 0 && roomDoNamespace) {
        await broadcastRoomUpdate(r.id, db, roomDoNamespace);
      }
      console.log(`[Auto Settle] 已自动结算超时不活跃房间 ID: ${r.id}`);
    }
  } catch (err) {
    console.error('[Auto Settle] 自动结算出错:', err);
  }
}

// 微信 access_token 实例级内存缓存，避免每次生成二维码重复拉取
let cachedWxToken: { token: string; expiresAt: number } | null = null;

export async function getWechatAccessToken(env: Bindings): Promise<string> {
  const appid = env.WX_APPID || '';
  const secret = env.WX_SECRET || '';
  if (!appid || !secret) {
    throw new Error('缺少微信凭证');
  }

  const now = Date.now();
  if (cachedWxToken && cachedWxToken.expiresAt > now) {
    return cachedWxToken.token;
  }

  const tokenUrl = `https://api.weixin.qq.com/cgi-bin/token?grant_type=client_credential&appid=${encodeURIComponent(appid)}&secret=${encodeURIComponent(secret)}`;
  const tokenRes = await fetch(tokenUrl);
  const tokenData = (await tokenRes.json()) as { access_token?: string; expires_in?: number; errmsg?: string };

  if (!tokenData.access_token) {
    throw new Error(`Access Token 获取失败: ${tokenData.errmsg || 'unknown'}`);
  }

  const ttlMs = Math.max(60, (tokenData.expires_in || 7200) - 300) * 1000;
  cachedWxToken = {
    token: tokenData.access_token,
    expiresAt: now + ttlMs
  };
  return tokenData.access_token;
}
