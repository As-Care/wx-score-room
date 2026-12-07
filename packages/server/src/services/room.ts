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
}

export const DEFAULT_ASSET_BASE = 'https://score-room.carelife.top';

export function getPublicAssetBase(env: Bindings): string {
  return (env.PUBLIC_ASSET_BASE || DEFAULT_ASSET_BASE).replace(/\/$/, '');
}

/**
 * 统一读取系统配置
 */
export async function getSystemConfigs(db: D1Database): Promise<SystemConfigMap> {
  const res = await db.prepare('SELECT key, value FROM system_configs').all<{ key: string; value: string }>();
  const configs: SystemConfigMap = {
    announcement: '',
    max_active_rooms: '5',
    maintenance_mode: '0'
  };

  for (const row of res.results || []) {
    if (row.key === 'announcement' || row.key === 'max_active_rooms' || row.key === 'maintenance_mode') {
      configs[row.key] = row.value ?? '';
    }
  }
  return configs;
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
        `SELECT ru.user_id, u.nickname, u.avatar_url, ROUND(ru.score, 2) as score
         FROM room_users ru
         JOIN users u ON ru.user_id = u.id
         WHERE ru.room_id = ?`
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
 * 清理超过 30 分钟且只有 <= 1 人的空置房间
 */
export async function cleanupExpiredRooms(db: D1Database): Promise<{ deletedCount: number; roomIds: number[] }> {
  try {
    const expiredRooms = await db
      .prepare(
        `SELECT id FROM rooms
         WHERE status = 0
           AND created_at < datetime('now', '-30 minutes')
           AND (SELECT COUNT(1) FROM room_users ru WHERE ru.room_id = rooms.id) <= 1`
      )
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
        db.prepare('DELETE FROM rooms WHERE id = ?').bind(roomId)
      );
    }
    await db.batch(statements);
    console.log(`[Cleanup] 成功清理 ${roomIds.length} 个超时单人无效房间`);
    return { deletedCount: roomIds.length, roomIds };
  } catch (err) {
    console.error('[Cleanup] 清理超时房间出错:', err);
    throw err;
  }
}

/**
 * 自动结算超过 1 小时无有效转账的多人房间（单人空房交由 cleanupExpiredRooms 清理）
 */
export async function autoSettleInactiveRooms(
  db: D1Database,
  roomDoNamespace?: DurableObjectNamespace
): Promise<void> {
  try {
    const inactiveRooms = await db
      .prepare(
        `SELECT id FROM rooms
         WHERE status = 0
           AND (SELECT COUNT(1) FROM room_users ru WHERE ru.room_id = rooms.id) > 1
           AND datetime(COALESCE(
             (SELECT MAX(created_at) FROM transactions WHERE room_id = rooms.id AND is_undone = 0),
             created_at
           )) < datetime('now', '-1 hour')`
      )
      .all<{ id: number }>();

    const results = inactiveRooms.results || [];
    for (const r of results) {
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
