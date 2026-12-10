import type { Bindings, RoomPlayerRow, RoomRow, TransactionRow } from '../types';
import { roundScore } from '../utils/math';
import { prepareBillCounts, prepareBillRows, formatBillPage, preparePlayerBillTotals } from './billPage';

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

const SYSTEM_CONFIG_CACHE_TTL_MS = 30_000;
const systemConfigCache = new WeakMap<D1Database, { data: SystemConfigMap; expiresAt: number }>();

export function invalidateSystemConfigsCache(db: D1Database): void {
  systemConfigCache.delete(db);
}

/**
 * 统一读取系统配置（Worker 进程内 30 秒缓存，避免高频接口重复查库）
 */
export async function getSystemConfigs(db: D1Database, options?: { bypassCache?: boolean }): Promise<SystemConfigMap> {
  const now = Date.now();
  if (!options?.bypassCache) {
    const cached = systemConfigCache.get(db);
    if (cached && cached.expiresAt > now) {
      return { ...cached.data };
    }
  }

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

  systemConfigCache.set(db, { data: configs, expiresAt: now + SYSTEM_CONFIG_CACHE_TTL_MS });
  return { ...configs };
}

/**
 * 级联删除房间及其流水、成员关系，以及仅属于该房间的虚拟游客账号
 */
export async function deleteRoomCascade(
  db: D1Database,
  roomId: number,
  condition = '1',
  bindings: Array<string | number> = []
): Promise<boolean> {
  // 在流水与成员仍完整时判断能否删房。D1 在本批事务结束时统一检查外键。
  const roomGone = 'NOT EXISTS (SELECT 1 FROM rooms WHERE id = ?)';
  const [, deleted] = await db.batch([
    db.prepare('PRAGMA defer_foreign_keys = ON'),
    db.prepare(`DELETE FROM rooms WHERE id = ? AND (${condition})`).bind(roomId, ...bindings),
    db.prepare(`DELETE FROM transactions WHERE room_id = ? AND ${roomGone}`).bind(roomId, roomId),
    db.prepare(`DELETE FROM room_users WHERE room_id = ? AND ${roomGone}`).bind(roomId, roomId),
    db
      .prepare(`DELETE FROM users WHERE COALESCE(is_guest, 0) = 1 AND openid GLOB ? AND ${roomGone}
                AND NOT EXISTS (SELECT 1 FROM room_users WHERE user_id = users.id)
                AND NOT EXISTS (SELECT 1 FROM transactions WHERE from_user_id = users.id OR to_user_id = users.id)`)
      .bind(`guest_r${roomId}_*`, roomId)
  ]);
  return deleted.meta.changes === 1;
}

export const singleEmptyRoom = `status = 0
  AND (SELECT COUNT(*) FROM room_users WHERE room_id = rooms.id) <= 1
  AND NOT EXISTS (SELECT 1 FROM transactions WHERE room_id = rooms.id AND is_undone = 0)`;
export const expiredSingleRoom = `${singleEmptyRoom} AND created_at < datetime('now', ?)`;
const inactiveMultiRoom = `status = 0
  AND (SELECT COUNT(*) FROM room_users WHERE room_id = rooms.id) > 1
  AND datetime(COALESCE((SELECT MAX(created_at) FROM transactions WHERE room_id = rooms.id AND is_undone = 0),
                        rooms.created_at)) < datetime('now', ?)`;

/**
 * 统一拉取房间完整快照（供 poll 与 WebSocket 广播复用）
 */
export async function fetchRoomFullState(db: D1Database, roomId: number): Promise<RoomFullState | null> {
  const state = await fetchRoomState(db, roomId, false);
  if (!state || 'forbidden' in state) return null;
  return state as RoomFullState;
}

export async function fetchRoomState(db: D1Database, roomId: number, paged: boolean, memberUserId?: number) {
  // 版本号、余额、成员权限和流水必须来自同一事务，避免并发记分时读到跨版本的账单。
  const statements: D1PreparedStatement[] = [
    db.prepare('SELECT * FROM rooms WHERE id = ?').bind(roomId),
    db
      .prepare(
        `SELECT ru.user_id, COALESCE(u.nickname, '玩家 #' || ru.user_id) as nickname, u.avatar_url, ROUND(ru.score, 2) as score,
                COALESCE(u.is_guest, 0) as is_guest,
                CASE WHEN EXISTS (
                  SELECT 1 FROM transactions t
                  WHERE t.room_id = ru.room_id
                    AND t.is_undone = 0
                    AND (t.from_user_id = ru.user_id OR t.to_user_id = ru.user_id)
                ) THEN 1 ELSE 0 END as has_tx
         FROM room_users ru
         LEFT JOIN users u ON ru.user_id = u.id
         WHERE ru.room_id = ?
         ORDER BY ru.joined_at ASC`
      )
      .bind(roomId),
    paged ? prepareBillRows(db, roomId) : db
      .prepare(
        `SELECT t.id, t.from_user_id, COALESCE(u1.nickname, '玩家 #' || t.from_user_id) as from_nickname,
                t.to_user_id, CASE WHEN t.to_user_id = 0 THEN '茶水金库'
                  ELSE COALESCE(u2.nickname, '玩家 #' || t.to_user_id) END as to_nickname,
                ROUND(t.amount, 2) as amount, ROUND(t.tea_deducted, 2) as tea_deducted,
                t.is_undone, t.created_at
         FROM transactions t
         LEFT JOIN users u1 ON t.from_user_id = u1.id
         LEFT JOIN users u2 ON t.to_user_id = u2.id
         WHERE t.room_id = ?
         ORDER BY t.created_at DESC, t.id DESC`
      )
      .bind(roomId)
  ];
  if (paged) {
    statements.push(prepareBillCounts(db, roomId), preparePlayerBillTotals(db, roomId));
  }
  const memberStmtIndex = memberUserId !== undefined ? statements.length : -1;
  if (memberUserId !== undefined) {
    statements.push(
      db.prepare('SELECT has_viewed_settle FROM room_users WHERE room_id = ? AND user_id = ?').bind(roomId, memberUserId)
    );
  }

  const results = await db.batch<Record<string, unknown>>(statements);
  const [roomRes, playersRes, txRes] = results;

  const room = roomRes.results[0] as unknown as RoomRow | undefined;
  if (!room) return null;

  const memberRow = memberStmtIndex >= 0
    ? (results[memberStmtIndex].results[0] as { has_viewed_settle?: number } | undefined)
    : undefined;
  if (memberUserId !== undefined && !memberRow) {
    return { forbidden: true as const };
  }

  room.total_tea_money = roundScore(room.total_tea_money);
  room.tea_money_per_tx = roundScore(room.tea_money_per_tx);
  room.accumulated_tea_money = roundScore(room.accumulated_tea_money);

  let teaProgress = 0;
  if (room.total_tea_money > 0) {
    teaProgress = Math.min(100, Math.floor((room.accumulated_tea_money / room.total_tea_money) * 100));
  }

  const players = playersRes.results as unknown as RoomPlayerRow[];
  const rows = txRes.results as unknown as TransactionRow[];
  const extraMember = memberUserId !== undefined ? { has_viewed_settle: memberRow?.has_viewed_settle || 0 } : {};
  if (!paged) return { room, players, transactions: rows, teaProgress, ...extraMember };
  const counts = results[3];
  const totals = results[4];
  const stats = counts.results[0];
  return {
    room, players, teaProgress,
    ...formatBillPage(rows, Number(stats.valid_count)),
    bill_stats: { ...stats, player_totals: totals.results },
    ...extraMember
  };
}

/**
 * 广播房间状态更新给所有在线玩家
 */
export async function broadcastRoomUpdate(roomId: number, roomDoNamespace: DurableObjectNamespace): Promise<void> {
  try {
    if (!Number.isInteger(roomId) || roomId <= 0) return;
    const stub = roomDoNamespace.get(roomDoNamespace.idFromName(String(roomId)));
    const response = await stub.fetch(new Request(`https://do/broadcast?room_id=${roomId}`, { method: 'POST' }));
    if (!response.ok) throw new Error(`广播房间更新失败 (${response.status})`);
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

    const expiredRooms = await db.prepare(`SELECT id, version FROM rooms WHERE ${expiredSingleRoom}`)
      .bind(modifier).all<{ id: number; version: number }>();

    const roomIds: number[] = [];
    for (const room of expiredRooms.results) {
      if (await deleteRoomCascade(db, room.id, `version = ? AND ${expiredSingleRoom}`, [room.version, modifier])) {
        roomIds.push(room.id);
      }
    }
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
        `SELECT id, version,
                EXISTS (SELECT 1 FROM transactions WHERE room_id = rooms.id AND is_undone = 0) AS has_valid_tx
         FROM rooms WHERE ${inactiveMultiRoom}`
      )
      .bind(modifier)
      .all<{ id: number; version: number; has_valid_tx: number }>();

    const results = inactiveRooms.results || [];
    for (const r of results) {
      if (!r.has_valid_tx) {
        const noTransactions = 'NOT EXISTS (SELECT 1 FROM transactions WHERE room_id = rooms.id AND is_undone = 0)';
        await deleteRoomCascade(db, r.id, `version = ? AND ${inactiveMultiRoom} AND ${noTransactions}`, [r.version, modifier]);
        continue;
      }

      const updateRes = await db
        .prepare(`UPDATE rooms SET status = 1, version = version + 1
                  WHERE id = ? AND version = ? AND ${inactiveMultiRoom}
                  AND EXISTS (SELECT 1 FROM transactions WHERE room_id = rooms.id AND is_undone = 0)`)
        .bind(r.id, r.version, modifier)
        .run();

      if (updateRes.meta.changes > 0 && roomDoNamespace) {
        await broadcastRoomUpdate(r.id, roomDoNamespace);
      }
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
