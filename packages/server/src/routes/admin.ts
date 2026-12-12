import { Hono } from 'hono';
import { ensureSchema } from '../db/schema';
import { auditRoomLedger } from '../services/ledgerAudit';
import {
  broadcastRoomUpdate,
  cleanupExpiredRooms,
  deleteRoomCascade,
  fetchRoomFullState,
  getSystemConfigs,
  invalidateSystemConfigsCache,
  singleEmptyRoom
} from '../services/room';
import type { AppEnv } from '../types';
import { authenticateAdmin, issueAdminToken, verifyAdminLogin } from '../utils/auth';
import { parsePositiveInt, roundScore } from '../utils/math';
import { handleRouteError, jsonErr, jsonOk } from '../utils/response';

export const adminRoutes = new Hono<AppEnv>();

// 1. 管理员登录（支持 Wrangler Secret 配置 + 签发 HMAC-SHA256 Token）
adminRoutes.post('/api/admin/login', async (c) => {
  try {
    const body = await c.req.json().catch(() => ({} as Record<string, unknown>));
    const username = typeof body.username === 'string' ? body.username.trim() : '';
    const password = typeof body.password === 'string' ? body.password : '';

    if (!username || !password) {
      return jsonErr(400, '请输入用户名和密码');
    }

    if (!verifyAdminLogin(username, password, c.env)) {
      return jsonErr(401, '用户名或密码错误');
    }

    const token = await issueAdminToken(username, c.env);
    return jsonOk({ token });
  } catch (err) {
    return handleRouteError(err, '登录失败');
  }
});

// 2. 大盘数据总览（排除系统虚拟账号 id=0，补充今日指标、累计茶水与近7天趋势）
adminRoutes.get('/api/admin/dashboard', async (c) => {
  try {
    await authenticateAdmin(c.req.raw, c.env);
    await ensureSchema(c.env.DB);

    const [
      totalUsersRes,
      activeRoomsRes,
      totalRoomsRes,
      totalTxsRes,
      todayUsersRes,
      todayRoomsRes,
      totalTeaRes,
      roomTrend,
      txTrend
    ] = await c.env.DB.batch<any>([
      c.env.DB.prepare('SELECT COUNT(1) as total FROM users WHERE id > 0 AND COALESCE(is_guest, 0) = 0'),
      c.env.DB.prepare('SELECT COUNT(1) as total FROM rooms WHERE status = 0'),
      c.env.DB.prepare('SELECT COUNT(1) as total FROM rooms'),
      c.env.DB.prepare('SELECT COUNT(1) as total FROM transactions WHERE is_undone = 0'),
      c.env.DB.prepare("SELECT COUNT(1) as total FROM users WHERE id > 0 AND COALESCE(is_guest, 0) = 0 AND date(created_at, '+8 hours') = date('now', '+8 hours')"),
      c.env.DB.prepare("SELECT COUNT(1) as total FROM rooms WHERE date(created_at, '+8 hours') = date('now', '+8 hours')"),
      c.env.DB.prepare('SELECT ROUND(COALESCE(SUM(accumulated_tea_money), 0), 2) as total FROM rooms'),
      c.env.DB.prepare(
        `SELECT date(created_at, '+8 hours') as day, COUNT(1) as count
         FROM rooms
         WHERE date(created_at, '+8 hours') >= date('now', '+8 hours', '-6 days')
         GROUP BY day
         ORDER BY day ASC`
      ),
      c.env.DB.prepare(
        `SELECT date(created_at, '+8 hours') as day, COUNT(1) as count
         FROM transactions
         WHERE is_undone = 0
           AND date(created_at, '+8 hours') >= date('now', '+8 hours', '-6 days')
         GROUP BY day
         ORDER BY day ASC`
      )
    ]);

    const totalUsers = totalUsersRes.results[0] as { total: number } | undefined;
    const activeRooms = activeRoomsRes.results[0] as { total: number } | undefined;
    const totalRooms = totalRoomsRes.results[0] as { total: number } | undefined;
    const totalTxs = totalTxsRes.results[0] as { total: number } | undefined;
    const todayUsers = todayUsersRes.results[0] as { total: number } | undefined;
    const todayRooms = todayRoomsRes.results[0] as { total: number } | undefined;
    const totalTea = totalTeaRes.results[0] as { total: number } | undefined;

    // 构造连续 7 天日期序列（按东八区）
    const roomMap = new Map((roomTrend.results || []).map((r: { day: string; count: number }) => [r.day, r.count]));
    const txMap = new Map((txTrend.results || []).map((r: { day: string; count: number }) => [r.day, r.count]));
    const recentTrend: Array<{ day: string; label: string; rooms: number; transactions: number }> = [];
    const nowSh = Date.now() + 8 * 3600 * 1000;
    for (let i = 6; i >= 0; i--) {
      const d = new Date(nowSh - i * 24 * 3600 * 1000);
      const y = d.getUTCFullYear();
      const m = String(d.getUTCMonth() + 1).padStart(2, '0');
      const dayNum = String(d.getUTCDate()).padStart(2, '0');
      const dayStr = `${y}-${m}-${dayNum}`;
      recentTrend.push({
        day: dayStr,
        label: `${m}-${dayNum}`,
        rooms: roomMap.get(dayStr) || 0,
        transactions: txMap.get(dayStr) || 0
      });
    }

    return jsonOk({
      total_users: totalUsers?.total || 0,
      active_rooms: activeRooms?.total || 0,
      total_rooms: totalRooms?.total || 0,
      total_transactions: totalTxs?.total || 0,
      today_users: todayUsers?.total || 0,
      today_rooms: todayRooms?.total || 0,
      total_tea_money: roundScore(totalTea?.total),
      recent_trend: recentTrend
    });
  } catch (err) {
    return handleRouteError(err, '获取大盘数据失败');
  }
});

// 3. 用户状态管理 (拉黑/解封)
adminRoutes.post('/api/admin/user/status', async (c) => {
  try {
    await authenticateAdmin(c.req.raw, c.env);
    await ensureSchema(c.env.DB);

    const body = await c.req.json().catch(() => ({} as Record<string, unknown>));
    const userId = parsePositiveInt(body.userId);
    const status = body.status;

    if (!userId || (status !== 0 && status !== 1)) {
      return jsonErr(400, '请求参数不完整或无效');
    }

    await c.env.DB.prepare('UPDATE users SET status = ? WHERE id = ? AND id > 0').bind(status, userId).run();
    return jsonOk({ success: true });
  } catch (err) {
    return handleRouteError(err, '修改用户状态失败');
  }
});

// 4. 获取指定用户的房间对账明细
adminRoutes.get('/api/admin/user/rooms', async (c) => {
  try {
    await authenticateAdmin(c.req.raw, c.env);
    await ensureSchema(c.env.DB);

    const userId = parsePositiveInt(c.req.query('userId'));
    if (!userId) {
      return jsonErr(400, '请求参数 userId 无效');
    }

    const roomsRes = await c.env.DB
      .prepare(
        `SELECT ru.room_id, ROUND(ru.score, 2) as score, ru.joined_at,
                r.room_code, r.status, r.created_at,
                u_owner.nickname as owner_nickname
         FROM room_users ru
         JOIN rooms r ON ru.room_id = r.id
         LEFT JOIN users u_owner ON r.owner_id = u_owner.id
         WHERE ru.user_id = ?
         ORDER BY ru.joined_at DESC`
      )
      .bind(userId)
      .all<any>();

    return jsonOk(roomsRes.results || []);
  } catch (err) {
    return handleRouteError(err, '获取用户战绩明细失败');
  }
});

adminRoutes.delete('/api/admin/user/game-history', async (c) => {
  try {
    await authenticateAdmin(c.req.raw, c.env);
    const rawId = c.req.query('userId');
    const userId = Number(rawId);
    if (!Number.isSafeInteger(userId) || userId <= 0 || String(userId) !== rawId) {
      return jsonErr(400, '用户 ID 无效');
    }

    const db = c.env.DB;
    await ensureSchema(db);
    const targetUser = 'FROM users WHERE id = ?1 AND COALESCE(is_guest, 0) = 0';
    const userInTransaction = '(from_user_id = ?1 OR to_user_id = ?1 OR request_actor_id = ?1)';
    const linkedRoom = `SELECT room_code FROM rooms WHERE owner_id = ?1
      UNION ALL
      SELECT r.room_code FROM room_users ru JOIN rooms r ON r.id = ru.room_id WHERE ru.user_id = ?1
      UNION ALL
      SELECT r.room_code FROM transactions t JOIN rooms r ON r.id = t.room_id WHERE ${userInTransaction}
      LIMIT 1`;
    const canClear = `EXISTS (SELECT 1 ${targetUser}) AND NOT EXISTS (${linkedRoom})`;

    // 检查和清理共用一个 D1 事务，期间不能插入新的房间关联。
    const [user, transactions, memberships] = await db.batch<{ room_code: string | null }>([
      db.prepare(`SELECT (${linkedRoom}) AS room_code ${targetUser}`).bind(userId),
      db.prepare(`DELETE FROM transactions WHERE ${userInTransaction} AND ${canClear}`).bind(userId),
      db.prepare(`DELETE FROM room_users WHERE user_id = ?1 AND ${canClear}`).bind(userId)
    ]);
    const target = user.results[0];
    if (!target) return jsonErr(404, '用户不存在');
    if (target.room_code !== null) {
      return jsonErr(409, `该用户仍关联房间「${target.room_code}」。请先在房间管理中删除关联房间，再清空对局。`, 409);
    }
    return jsonOk({ cleared_records: transactions.meta.changes + memberships.meta.changes });
  } catch (err) {
    return handleRouteError(err, '清空用户对局失败');
  }
});

// 5. 读取系统配置
adminRoutes.get('/api/admin/config', async (c) => {
  try {
    await authenticateAdmin(c.req.raw, c.env);
    await ensureSchema(c.env.DB);
    const configs = await getSystemConfigs(c.env.DB, { bypassCache: true });
    return jsonOk(configs);
  } catch (err) {
    return handleRouteError(err, '获取系统配置失败');
  }
});

// 6. 保存系统配置
adminRoutes.post('/api/admin/config', async (c) => {
  try {
    await authenticateAdmin(c.req.raw, c.env);
    await ensureSchema(c.env.DB);

    const body = await c.req.json().catch(() => ({} as Record<string, unknown>));
    const statements: D1PreparedStatement[] = [];

    if (body.announcement !== undefined) {
      const val = String(body.announcement).slice(0, 300);
      statements.push(
        c.env.DB
          .prepare('INSERT INTO system_configs (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = ?')
          .bind('announcement', val, val)
      );
    }

    if (body.max_active_rooms !== undefined) {
      const num = parseInt(String(body.max_active_rooms), 10);
      if (!Number.isInteger(num) || num < 1 || num > 50) {
        return jsonErr(400, '单用户最大活跃房间数需在 1 ~ 50 之间');
      }
      const val = String(num);
      statements.push(
        c.env.DB
          .prepare('INSERT INTO system_configs (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = ?')
          .bind('max_active_rooms', val, val)
      );
    }

    if (body.maintenance_mode !== undefined) {
      const val = String(body.maintenance_mode) === '1' ? '1' : '0';
      statements.push(
        c.env.DB
          .prepare('INSERT INTO system_configs (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = ?')
          .bind('maintenance_mode', val, val)
      );
    }

    if (body.single_room_expire_minutes !== undefined) {
      const num = parseInt(String(body.single_room_expire_minutes), 10);
      if (!Number.isInteger(num) || num < 5 || num > 1440) {
        return jsonErr(400, '单人空房超时清理时间需在 5 ~ 1440 分钟之间');
      }
      const val = String(num);
      statements.push(
        c.env.DB
          .prepare('INSERT INTO system_configs (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = ?')
          .bind('single_room_expire_minutes', val, val)
      );
    }

    if (body.multi_room_auto_settle_minutes !== undefined) {
      const num = parseInt(String(body.multi_room_auto_settle_minutes), 10);
      if (!Number.isInteger(num) || num < 10 || num > 1440) {
        return jsonErr(400, '多人无活动自动结算/清理时间需在 10 ~ 1440 分钟之间');
      }
      const val = String(num);
      statements.push(
        c.env.DB
          .prepare('INSERT INTO system_configs (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = ?')
          .bind('multi_room_auto_settle_minutes', val, val)
      );
    }

    if (statements.length > 0) {
      await c.env.DB.batch(statements);
      invalidateSystemConfigsCache(c.env.DB);
    }

    return jsonOk({ success: true });
  } catch (err) {
    return handleRouteError(err, '保存系统配置失败');
  }
});

// 7. 房间列表（支持状态筛选与排序）
adminRoutes.get('/api/admin/rooms', async (c) => {
  try {
    await authenticateAdmin(c.req.raw, c.env);
    await ensureSchema(c.env.DB);

    const page = Math.max(1, parseInt(c.req.query('page') || '1', 10) || 1);
    const pageSize = Math.min(100, Math.max(1, parseInt(c.req.query('pageSize') || '10', 10) || 10));
    const roomCode = (c.req.query('room_code') || '').trim().toUpperCase();
    const statusParam = c.req.query('status');
    const sortField = c.req.query('sortField') || '';
    const sortOrder = c.req.query('sortOrder') || '';

    const offset = (page - 1) * pageSize;
    const roomCodePattern = roomCode ? `%${roomCode}%` : '%';

    const whereConditions = ['r.room_code LIKE ?'];
    const whereParams: unknown[] = [roomCodePattern];

    if (statusParam === '0' || statusParam === '1') {
      whereConditions.push('r.status = ?');
      whereParams.push(parseInt(statusParam, 10));
    }

    const whereSql = whereConditions.join(' AND ');

    let orderBySql = 'r.id DESC';
    if (sortField && sortOrder) {
      const order = sortOrder === 'ascend' ? 'ASC' : 'DESC';
      if (sortField === 'max_winner_score') {
        orderBySql = `COALESCE(max_winner_score, 0) ${order}, r.id DESC`;
      } else if (sortField === 'max_loser_score') {
        orderBySql = `COALESCE(max_loser_score, 0) ${order}, r.id DESC`;
      }
    }

    const [countBatch, listRes] = await c.env.DB.batch<any>([
      c.env.DB
        .prepare(`SELECT COUNT(1) as total FROM rooms r WHERE ${whereSql}`)
        .bind(...whereParams),
      c.env.DB
        .prepare(
          `SELECT r.id, r.room_code,
                  ROUND(r.total_tea_money, 2) as total_tea_money,
                  ROUND(r.tea_money_per_tx, 2) as tea_money_per_tx,
                  r.tea_mode,
                  ROUND(r.accumulated_tea_money, 2) as accumulated_tea_money,
                  r.version, r.status, r.created_at,
                  u.nickname as owner_nickname,
                  (SELECT COUNT(1) FROM room_users ru WHERE ru.room_id = r.id) as player_count,
                  EXISTS (SELECT 1 FROM transactions t WHERE t.room_id = r.id AND t.is_undone = 0) as has_valid_tx,
                  (SELECT u2.nickname FROM room_users ru2 JOIN users u2 ON ru2.user_id = u2.id WHERE ru2.room_id = r.id AND ru2.score > 0 ORDER BY ru2.score DESC, ru2.user_id ASC LIMIT 1) as max_winner_name,
                  (SELECT ROUND(ru2.score, 2) FROM room_users ru2 WHERE ru2.room_id = r.id AND ru2.score > 0 ORDER BY ru2.score DESC LIMIT 1) as max_winner_score,
                  (SELECT u3.nickname FROM room_users ru3 JOIN users u3 ON ru3.user_id = u3.id WHERE ru3.room_id = r.id AND ru3.score < 0 ORDER BY ru3.score ASC, ru3.user_id ASC LIMIT 1) as max_loser_name,
                  (SELECT ROUND(ru3.score, 2) FROM room_users ru3 WHERE ru3.room_id = r.id AND ru3.score < 0 ORDER BY ru3.score ASC LIMIT 1) as max_loser_score
           FROM rooms r
           LEFT JOIN users u ON r.owner_id = u.id
           WHERE ${whereSql}
           ORDER BY ${orderBySql}
           LIMIT ? OFFSET ?`
        )
        .bind(...whereParams, pageSize, offset)
    ]);
    const countRes = countBatch.results[0] as { total: number } | undefined;

    return jsonOk({
      list: listRes.results || [],
      total: countRes?.total || 0,
      page,
      pageSize
    });
  } catch (err) {
    return handleRouteError(err, '获取房间列表失败');
  }
});

// 8. 管理端强制结算进行中房间
adminRoutes.post('/api/admin/room/settle', async (c) => {
  try {
    await authenticateAdmin(c.req.raw, c.env);
    await ensureSchema(c.env.DB);

    const body = await c.req.json().catch(() => ({} as Record<string, unknown>));
    const roomId = parsePositiveInt(body.room_id);
    if (!roomId) {
      return jsonErr(400, '缺失有效的房间ID');
    }

    const room = await c.env.DB.prepare('SELECT id, status FROM rooms WHERE id = ?').bind(roomId).first<any>();
    if (!room) {
      return jsonErr(404, '房间不存在');
    }
    if (room.status === 1) {
      return jsonErr(400, '该房间已经处于结算状态');
    }

    await c.env.DB
      .prepare('UPDATE rooms SET status = 1, version = version + 1 WHERE id = ? AND status = 0')
      .bind(roomId)
      .run();

    if (c.executionCtx?.waitUntil) {
      c.executionCtx.waitUntil(broadcastRoomUpdate(roomId, c.env.ROOM_DO));
    } else {
      broadcastRoomUpdate(roomId, c.env.ROOM_DO).catch((e) => console.error('管理员结算广播失败', e));
    }

    return jsonOk({ success: true });
  } catch (err) {
    return handleRouteError(err, '强制结算失败');
  }
});

// 9. 房间详情（含房间基础信息、玩家积分榜与流水明细）
adminRoutes.get('/api/admin/room/detail', async (c) => {
  try {
    await authenticateAdmin(c.req.raw, c.env);
    await ensureSchema(c.env.DB);

    const roomId = parsePositiveInt(c.req.query('room_id'));
    if (!roomId) {
      return jsonErr(400, '缺失房间ID');
    }

    const fullState = await fetchRoomFullState(c.env.DB, roomId);
    if (!fullState) {
      return jsonErr(404, '房间不存在');
    }

    const owner = await c.env.DB
      .prepare('SELECT nickname FROM users WHERE id = ?')
      .bind(fullState.room.owner_id)
      .first<{ nickname: string }>();

    const sortedPlayers = [...fullState.players].sort((a, b) => b.score - a.score || a.user_id - b.user_id);

    return jsonOk({
      room: {
        ...fullState.room,
        owner_nickname: owner?.nickname || '未知用户'
      },
      players: sortedPlayers,
      transactions: fullState.transactions,
      audit: auditRoomLedger(fullState)
    });
  } catch (err) {
    return handleRouteError(err, '获取房间详情失败');
  }
});

// 9.1 房间流水详情（保留兼容旧接口）
adminRoutes.get('/api/admin/room/transactions', async (c) => {
  try {
    await authenticateAdmin(c.req.raw, c.env);

    const roomId = parsePositiveInt(c.req.query('room_id'));
    if (!roomId) {
      return jsonErr(400, '缺失房间ID');
    }

    const txs = await c.env.DB
      .prepare(
        `SELECT t.id, ROUND(t.amount, 2) as amount, ROUND(t.tea_deducted, 2) as tea_deducted,
                t.is_undone, t.created_at,
                u1.nickname as from_nickname,
                COALESCE(u2.nickname, '茶水金库') as to_nickname
         FROM transactions t
         LEFT JOIN users u1 ON t.from_user_id = u1.id
         LEFT JOIN users u2 ON t.to_user_id = u2.id
         WHERE t.room_id = ?
         ORDER BY t.id DESC`
      )
      .bind(roomId)
      .all<any>();

    return jsonOk(txs.results || []);
  } catch (err) {
    return handleRouteError(err, '获取流水详情失败');
  }
});

// 10. 删除房间
adminRoutes.delete('/api/admin/room', async (c) => {
  try {
    await authenticateAdmin(c.req.raw, c.env);

    const roomId = parsePositiveInt(c.req.query('room_id'));
    if (!roomId) {
      return jsonErr(400, '缺失房间ID');
    }

    const deleted = await deleteRoomCascade(c.env.DB, roomId, `status = 1 OR (${singleEmptyRoom})`);
    if (!deleted) {
      const room = await c.env.DB.prepare('SELECT 1 FROM rooms WHERE id = ?').bind(roomId).first();
      return room ? jsonErr(400, '进行中的房间已有多人或有效流水，请先强制结算') : jsonErr(404, '房间不存在');
    }

    return jsonOk({ success: true });
  } catch (err) {
    return handleRouteError(err, '删除房间失败');
  }
});

// 10.5 管理端一键清理所有超时单人过期房间（创建超 30 分钟且人数 <= 1）
adminRoutes.post('/api/admin/rooms/cleanup', async (c) => {
  try {
    await authenticateAdmin(c.req.raw, c.env);
    await ensureSchema(c.env.DB);

    const { deletedCount, roomIds } = await cleanupExpiredRooms(c.env.DB);
    return jsonOk({
      deleted_count: deletedCount,
      room_ids: roomIds
    });
  } catch (err) {
    return handleRouteError(err, '清理过期房间失败');
  }
});

// 11. 用户列表（排除 id=0 系统虚拟账号，统一有效已结算对局统计口径）
adminRoutes.get('/api/admin/users', async (c) => {
  try {
    await authenticateAdmin(c.req.raw, c.env);
    await ensureSchema(c.env.DB);

    const page = Math.max(1, parseInt(c.req.query('page') || '1', 10) || 1);
    const pageSize = Math.min(100, Math.max(1, parseInt(c.req.query('pageSize') || '10', 10) || 10));
    const nickname = (c.req.query('nickname') || '').trim();
    const sortField = c.req.query('sortField') || '';
    const sortOrder = c.req.query('sortOrder') || '';

    const offset = (page - 1) * pageSize;
    const nicknamePattern = nickname ? `%${nickname}%` : '%';

    let orderBySql = 'u.id DESC';
    if (sortField && sortOrder) {
      const order = sortOrder === 'ascend' ? 'ASC' : 'DESC';
      if (sortField === 'total_games') {
        orderBySql = `total_games ${order}, u.id DESC`;
      } else if (sortField === 'won_games') {
        orderBySql = `won_games ${order}, u.id DESC`;
      } else if (sortField === 'lost_games') {
        orderBySql = `lost_games ${order}, u.id DESC`;
      } else if (sortField === 'total_score') {
        orderBySql = `total_score ${order}, u.id DESC`;
      } else if (sortField === 'win_rate') {
        orderBySql = `(CAST(won_games AS FLOAT) / CASE WHEN total_games = 0 THEN 1 ELSE total_games END) ${order}, u.id DESC`;
      }
    }

    const validSettledFilter = `
      r.status = 1
      AND EXISTS (SELECT 1 FROM transactions t WHERE t.room_id = r.id AND t.is_undone = 0)
      AND (SELECT COUNT(1) FROM room_users ru3 WHERE ru3.room_id = r.id) > 1
    `;

    const [countBatch, listRes] = await c.env.DB.batch<any>([
      c.env.DB
        .prepare('SELECT COUNT(1) as total FROM users WHERE id > 0 AND COALESCE(is_guest, 0) = 0 AND nickname LIKE ?')
        .bind(nicknamePattern),
      c.env.DB
        .prepare(
          `SELECT u.id, u.nickname, u.avatar_url, u.openid, u.created_at, u.status,
                  (SELECT COUNT(1) FROM room_users ru JOIN rooms r ON ru.room_id = r.id WHERE ru.user_id = u.id AND ${validSettledFilter}) as total_games,
                  (SELECT COUNT(1) FROM room_users ru JOIN rooms r ON ru.room_id = r.id WHERE ru.user_id = u.id AND ru.score > 0 AND ${validSettledFilter}) as won_games,
                  (SELECT COUNT(1) FROM room_users ru JOIN rooms r ON ru.room_id = r.id WHERE ru.user_id = u.id AND ru.score < 0 AND ${validSettledFilter}) as lost_games,
                  (SELECT ROUND(COALESCE(SUM(ru.score), 0), 2) FROM room_users ru JOIN rooms r ON ru.room_id = r.id WHERE ru.user_id = u.id AND ${validSettledFilter}) as total_score
           FROM users u
           WHERE u.id > 0 AND COALESCE(u.is_guest, 0) = 0 AND u.nickname LIKE ?
           ORDER BY ${orderBySql}
           LIMIT ? OFFSET ?`
        )
        .bind(nicknamePattern, pageSize, offset)
    ]);
    const countRes = countBatch.results[0] as { total: number } | undefined;

    return jsonOk({
      list: listRes.results || [],
      total: countRes?.total || 0,
      page,
      pageSize
    });
  } catch (err) {
    return handleRouteError(err, '获取用户列表失败');
  }
});
