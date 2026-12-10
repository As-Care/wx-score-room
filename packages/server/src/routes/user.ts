import { Hono } from 'hono';
import { ensureSchema } from '../db/schema';
import {
  autoSettleInactiveRooms,
  cleanupExpiredRooms,
  getPublicAssetBase,
  getSystemConfigs,
  parseTimeoutMinutes
} from '../services/room';
import type { AppEnv, UserRow } from '../types';
import { authenticateUser, dbGetOrCreateUser, fetchOpenId, issueUserSession } from '../utils/auth';
import { parsePositiveInt, roundScore } from '../utils/math';
import { AppError, handleRouteError, jsonErr, jsonOk } from '../utils/response';

type TimeRangeKey = 'all' | 'week' | 'month' | 'year';

function formatSqliteUtc(ms: number): string {
  const d = new Date(ms);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  const ss = String(d.getUTCSeconds()).padStart(2, '0');
  return `${y}-${m}-${day} ${hh}:${mm}:${ss}`;
}

function getRangeCutoffUtc(rawRange?: string): { range: TimeRangeKey; cutoffUtc: string | null } {
  const range: TimeRangeKey =
    rawRange === 'week' || rawRange === 'month' || rawRange === 'year' ? rawRange : 'all';
  if (range === 'all') {
    return { range, cutoffUtc: null };
  }

  const CST_OFFSET = 8 * 3600 * 1000;
  const nowCst = new Date(Date.now() + CST_OFFSET);
  const y = nowCst.getUTCFullYear();
  const m = nowCst.getUTCMonth();
  const day = nowCst.getUTCDate();

  let startCstMs: number;
  if (range === 'week') {
    const weekday = nowCst.getUTCDay();
    const daysSinceMon = (weekday + 6) % 7;
    startCstMs = Date.UTC(y, m, day - daysSinceMon, 0, 0, 0);
  } else if (range === 'month') {
    startCstMs = Date.UTC(y, m, 1, 0, 0, 0);
  } else {
    startCstMs = Date.UTC(y, 0, 1, 0, 0, 0);
  }

  return { range, cutoffUtc: formatSqliteUtc(startCstMs - CST_OFFSET) };
}

const ALLOWED_IMAGE_MIME = new Set([
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/webp',
  'image/gif'
]);

const ALLOWED_EXT = new Set(['jpg', 'jpeg', 'png', 'webp', 'gif']);
function buildRemarksMap(rows?: Array<{ target_user_id: number; remark: string }>): Record<string, string> {
  const map: Record<string, string> = {};
  for (const row of rows || []) {
    if (row.target_user_id > 0 && typeof row.remark === 'string' && row.remark) {
      map[String(row.target_user_id)] = row.remark;
    }
  }
  return map;
}

const MAX_UPLOAD_BYTES = 5 * 1024 * 1024; // 5MB

export const userRoutes = new Hono<AppEnv>();

// 1. 微信登录 / 注册
userRoutes.post('/api/user/login', async (c) => {
  try {
    await ensureSchema(c.env.DB);
    const body = await c.req.json().catch(() => ({} as Record<string, unknown>));
    const code = typeof body.code === 'string' ? body.code.trim() : '';
    if (!code) {
      return jsonErr(400, '缺失微信Code');
    }

    const openid = await fetchOpenId(code, c.env, c.req.raw);
    const user = await dbGetOrCreateUser(c.env.DB, openid);

    return jsonOk({
      token: await issueUserSession(c.env.DB, user.id),
      user
    });
  } catch (err) {
    return handleRouteError(err, '登录失败');
  }
});

// 2. 获取当前登录用户信息（附带当前进行中房间摘要及公开配置，并发读取减少 D1 串行往返）
userRoutes.get('/api/user/me', async (c) => {
  try {
    await ensureSchema(c.env.DB);
    const [user, configs] = await Promise.all([
      authenticateUser(c.req.raw, c.env),
      getSystemConfigs(c.env.DB)
    ]);

    if (c.executionCtx?.waitUntil) {
      c.executionCtx.waitUntil(cleanupExpiredRooms(c.env.DB).catch((e) => console.error('被动清理过期房间失败', e)));
    }

    const { singleExpireMinutes } = parseTimeoutMinutes(configs);

    const [activeRoomRes, remarksRes] = await c.env.DB.batch<any>([
      c.env.DB
        .prepare(
          `SELECT r.id, r.room_code, r.owner_id,
                  (SELECT COUNT(1) FROM room_users ru2 WHERE ru2.room_id = r.id) as player_count
           FROM room_users ru
           JOIN rooms r ON ru.room_id = r.id
           WHERE ru.user_id = ?
             AND r.status = 0
             AND NOT (
               r.created_at < datetime('now', ?)
               AND (SELECT COUNT(1) FROM room_users ru3 WHERE ru3.room_id = r.id) <= 1
               AND NOT EXISTS (SELECT 1 FROM transactions t WHERE t.room_id = r.id AND t.is_undone = 0)
             )
           ORDER BY r.id DESC
           LIMIT 1`
        )
        .bind(user.id, `-${singleExpireMinutes} minutes`),
      c.env.DB
        .prepare('SELECT target_user_id, remark FROM user_remarks WHERE owner_user_id = ?')
        .bind(user.id)
    ]);
    const activeRoom = activeRoomRes.results[0] as
      | { id: number; room_code: string; owner_id: number; player_count: number }
      | undefined;

    return jsonOk({
      ...user,
      remarks: buildRemarksMap(remarksRes.results),
      config: {
        announcement: configs.announcement,
        maintenance_mode: parseInt(configs.maintenance_mode || '0', 10) || 0
      },
      active_room: activeRoom
        ? {
            id: activeRoom.id,
            room_code: activeRoom.room_code,
            is_owner: activeRoom.owner_id === user.id,
            player_count: activeRoom.player_count || 1
          }
        : null
    });
  } catch (err) {
    return handleRouteError(err, '未授权');
  }
});

// 3. 更新个人信息（同时递增用户所在进行中房间的版本号，确保休眠端轮询同步）
userRoutes.post('/api/user/update', async (c) => {
  try {
    await ensureSchema(c.env.DB);
    const user = await authenticateUser(c.req.raw, c.env);
    const body = await c.req.json().catch(() => ({} as Record<string, unknown>));

    const nickname = typeof body.nickname === 'string' ? body.nickname.trim() : '';
    const avatarUrl = typeof body.avatar_url === 'string' && body.avatar_url.trim()
      ? body.avatar_url.trim()
      : null;

    if (!nickname) {
      return jsonErr(400, '昵称不能为空');
    }
    if (nickname.length > 24) {
      return jsonErr(400, '昵称长度不能超过24个字符');
    }

    await c.env.DB.batch([
      c.env.DB
        .prepare('UPDATE users SET nickname = ?, avatar_url = ? WHERE id = ?')
        .bind(nickname, avatarUrl, user.id),
      c.env.DB
        .prepare(
          `UPDATE rooms SET version = version + 1
           WHERE status = 0
             AND id IN (SELECT room_id FROM room_users WHERE user_id = ?)`
        )
        .bind(user.id)
    ]);

    const updatedUser = await c.env.DB
      .prepare('SELECT id, openid, nickname, avatar_url, created_at, status FROM users WHERE id = ?')
      .bind(user.id)
      .first<UserRow>();

    return jsonOk(updatedUser);
  } catch (err) {
    return handleRouteError(err, '更新个人信息失败');
  }
});

// 4. 上传头像图片至 Cloudflare R2 存储库（含类型与大小安全校验）
userRoutes.post('/api/upload', async (c) => {
  try {
    await ensureSchema(c.env.DB);
    await authenticateUser(c.req.raw, c.env);
    const body = await c.req.parseBody();
    const file = body['file'];

    if (!file || !(file instanceof File)) {
      return jsonErr(400, '未检测到上传文件');
    }

    if (file.size > MAX_UPLOAD_BYTES) {
      return jsonErr(400, '头像图片大小不能超过 5MB');
    }

    const contentType = (file.type || 'image/jpeg').toLowerCase();
    if (file.type && !ALLOWED_IMAGE_MIME.has(contentType)) {
      return jsonErr(400, '仅支持 JPG/PNG/WebP/GIF 格式图片');
    }

    const rawExt = file.name && file.name.includes('.')
      ? file.name.split('.').pop()?.toLowerCase() || 'jpg'
      : 'jpg';
    const fileExt = ALLOWED_EXT.has(rawExt) ? rawExt : 'jpg';
    const key = `avatars/${crypto.randomUUID()}.${fileExt}`;

    await c.env.AVATARS.put(key, file.stream(), {
      httpMetadata: {
        contentType: ALLOWED_IMAGE_MIME.has(contentType) ? contentType : 'image/jpeg',
        cacheControl: 'public, max-age=2592000, immutable'
      }
    });

    const avatarUrl = `${getPublicAssetBase(c.env)}/${key}`;
    return jsonOk({ avatarUrl });
  } catch (err) {
    return handleRouteError(err, '文件上传失败');
  }
});

// 5. 代理访问 R2 存储的头像资源（防路径遍历）
userRoutes.get('/api/avatar/avatars/:filename', async (c) => {
  try {
    const filename = c.req.param('filename');
    if (!filename || filename.includes('..') || filename.includes('/') || filename.includes('\\')) {
      return c.text('Invalid filename', 400);
    }

    const key = `avatars/${filename}`;
    const object = await c.env.AVATARS.get(key);
    if (!object) {
      return c.text('Avatar Not Found', 404);
    }

    const headers = new Headers();
    object.writeHttpMetadata(headers);
    headers.set('etag', object.httpEtag);
    headers.set('Cache-Control', 'public, max-age=2592000, immutable');

    return new Response(object.body, { headers });
  } catch (err) {
    console.error('[Avatar Proxy Error]', err);
    return c.text('Internal Server Error', 500);
  }
});

// 6. 个人中心战绩历史与战友榜查询（统一有效已结算对局口径，排除系统虚拟用户）
userRoutes.get('/api/user/history', async (c) => {
  try {
    await ensureSchema(c.env.DB);
    const user = await authenticateUser(c.req.raw, c.env);

    if (c.executionCtx?.waitUntil) {
      c.executionCtx.waitUntil(cleanupExpiredRooms(c.env.DB).catch((e) => console.error('被动清理过期房间失败', e)));
      c.executionCtx.waitUntil(autoSettleInactiveRooms(c.env.DB, c.env.ROOM_DO));
    } else {
      cleanupExpiredRooms(c.env.DB).catch((e) => console.error('被动清理过期房间失败', e));
      autoSettleInactiveRooms(c.env.DB, c.env.ROOM_DO).catch((e) => console.error('被动自动结算失败', e));
    }

    const page = Math.max(1, parseInt(c.req.query('page') || '1', 10) || 1);
    const limit = Math.min(50, Math.max(1, parseInt(c.req.query('limit') || '20', 10) || 20));
    const offset = (page - 1) * limit;
    const { range, cutoffUtc } = getRangeCutoffUtc(c.req.query('range'));

    const configs = await getSystemConfigs(c.env.DB);
    const { singleExpireMinutes } = parseTimeoutMinutes(configs);

    const rangeSql = cutoffUtc ? 'AND r.created_at >= ?' : '';
    const rangeBind = cutoffUtc ? [cutoffUtc] : [];

    const [history, friends, summaryRes, remarksRes] = await c.env.DB.batch<any>([
      c.env.DB
        .prepare(
          `SELECT r.id as room_id, r.room_code, r.owner_id, u.nickname as owner_nickname,
                  ROUND(ru.score, 2) as final_score,
                  ROUND(r.accumulated_tea_money, 2) as accumulated_tea_money,
                  r.created_at,
                  r.status as room_status,
                  EXISTS (SELECT 1 FROM transactions t WHERE t.room_id = r.id AND t.is_undone = 0) AS has_valid_tx,
                  CAST((strftime('%s', 'now') - strftime('%s', r.created_at)) / 60 AS INTEGER) as age_minutes,
                  (SELECT COUNT(1) FROM room_users ru_cnt WHERE ru_cnt.room_id = r.id) as player_count,
                  (SELECT group_concat(u2.nickname, '、')
                   FROM room_users ru2
                   JOIN users u2 ON ru2.user_id = u2.id
                   WHERE ru2.room_id = r.id) as player_names
           FROM room_users ru
           JOIN rooms r ON ru.room_id = r.id
           JOIN users u ON r.owner_id = u.id
           WHERE ru.user_id = ?
             ${rangeSql}
             AND (
               (r.status = 0)
               OR
               (r.status = 1
                AND EXISTS (SELECT 1 FROM transactions t WHERE t.room_id = r.id AND t.is_undone = 0)
                AND (SELECT COUNT(1) FROM room_users ru3 WHERE ru3.room_id = r.id) > 1)
             )
           ORDER BY r.created_at DESC
           LIMIT ? OFFSET ?`
        )
        .bind(user.id, ...rangeBind, limit, offset),

      // 共同对局战友榜：仅统计已结束且产生有效记分的多人房间，排除系统账号与房内临时虚拟牌友
      c.env.DB
        .prepare(
          `SELECT fu.user_id as friend_id, u.nickname, u.avatar_url,
                  COUNT(DISTINCT ru.room_id) as play_count,
                  ROUND(SUM(fu.score), 2) as net_score
           FROM room_users ru
           JOIN rooms r ON ru.room_id = r.id
           JOIN room_users fu ON ru.room_id = fu.room_id
           JOIN users u ON fu.user_id = u.id
           WHERE ru.user_id = ?
             AND fu.user_id != ?
             AND fu.user_id > 0
             AND COALESCE(u.is_guest, 0) = 0
             AND r.status = 1
             ${rangeSql}
             AND EXISTS (SELECT 1 FROM transactions t WHERE t.room_id = r.id AND t.is_undone = 0)
             AND (SELECT COUNT(1) FROM room_users ru3 WHERE ru3.room_id = r.id) > 1
           GROUP BY fu.user_id, u.nickname, u.avatar_url
           ORDER BY play_count DESC`
        )
        .bind(user.id, user.id, ...rangeBind),

      c.env.DB
        .prepare(
          `SELECT COUNT(1) as total,
                  SUM(CASE WHEN ru.score > 0 THEN 1 ELSE 0 END) as wins,
                  SUM(CASE WHEN ru.score < 0 THEN 1 ELSE 0 END) as losses,
                  ROUND(COALESCE(SUM(ru.score), 0), 2) as total_score
           FROM room_users ru
           JOIN rooms r ON ru.room_id = r.id
           WHERE ru.user_id = ?
             AND r.status = 1
             ${rangeSql}
             AND EXISTS (SELECT 1 FROM transactions t WHERE t.room_id = r.id AND t.is_undone = 0)
             AND (SELECT COUNT(1) FROM room_users ru3 WHERE ru3.room_id = r.id) > 1`
        )
        .bind(user.id, ...rangeBind),

      c.env.DB
        .prepare('SELECT target_user_id, remark FROM user_remarks WHERE owner_user_id = ?')
        .bind(user.id)
    ]);
    const summary = summaryRes.results[0];

    const historyWithExpire = (history.results || []).map((r: any) => {
      let expireMinutes: number | null = null;
      if (r.room_status === 0 && (r.player_count || 0) <= 1 && !r.has_valid_tx) {
        let age = r.age_minutes;
        if (typeof age !== 'number' || Number.isNaN(age)) {
          age = 0;
          if (r.created_at) {
            const createdAt = new Date(r.created_at.replace(' ', 'T') + 'Z');
            age = Math.floor((Date.now() - createdAt.getTime()) / (1000 * 60));
          }
        }
        expireMinutes = Math.max(0, singleExpireMinutes - age);
      }
      return {
        ...r,
        is_owner: r.owner_id === user.id,
        final_score: roundScore(r.final_score),
        accumulated_tea_money: roundScore(r.accumulated_tea_money),
        expire_minutes: expireMinutes
      };
    });

    const formattedFriends = (friends.results || []).map((f: any) => ({
      ...f,
      net_score: roundScore(f.net_score)
    }));

    return jsonOk({
      range,
      history: historyWithExpire,
      friends: formattedFriends,
      remarks: buildRemarksMap(remarksRes.results),
      summary: {
        total: summary?.total || 0,
        wins: summary?.wins || 0,
        losses: summary?.losses || 0,
        total_score: roundScore(summary?.total_score)
      }
    });
  } catch (err) {
    return handleRouteError(err, '获取战绩历史失败');
  }
});

// 6.5 战友交手详情查询（支持时间筛选）
userRoutes.get('/api/user/friend-detail', async (c) => {
  try {
    await ensureSchema(c.env.DB);
    const user = await authenticateUser(c.req.raw, c.env);

    const friendId = parsePositiveInt(c.req.query('friend_id'));
    if (!friendId || friendId === user.id) {
      return jsonErr(400, '无效的战友参数');
    }

    const { range, cutoffUtc } = getRangeCutoffUtc(c.req.query('range'));
    const rangeSql = cutoffUtc ? 'AND r.created_at >= ?' : '';
    const rangeBind = cutoffUtc ? [cutoffUtc] : [];

    const friend = await c.env.DB
      .prepare('SELECT id, nickname, avatar_url FROM users WHERE id = ? AND id > 0')
      .bind(friendId)
      .first<{ id: number; nickname: string; avatar_url: string | null }>();

    if (!friend) {
      return jsonErr(404, '未找到该战友信息');
    }

    const sharedRooms = `
      FROM room_users ru_me
      JOIN room_users ru_fr ON ru_me.room_id = ru_fr.room_id
      JOIN rooms r ON ru_me.room_id = r.id
      WHERE ru_me.user_id = ? AND ru_fr.user_id = ? AND r.status = 1
        ${rangeSql}
        AND EXISTS (SELECT 1 FROM transactions t WHERE t.room_id = r.id AND t.is_undone = 0)`;
    // 两个不同的成员都在该房间，已满足有效对局的人数条件。
    const [coRoomsRes, totalsRes, directRes] = await c.env.DB.batch([
      c.env.DB
        .prepare(
          `SELECT r.id as room_id, r.room_code, r.created_at, r.status as room_status,
                  ROUND(ru_me.score, 2) as my_score,
                  ROUND(ru_fr.score, 2) as friend_score,
                  (SELECT nickname FROM users WHERE id = r.owner_id) AS owner_nickname,
                  (SELECT COUNT(1) FROM room_users ru_cnt WHERE ru_cnt.room_id = r.id) as player_count
           ${sharedRooms}
           ORDER BY r.created_at DESC, r.id DESC
           LIMIT 50`
        )
        .bind(user.id, friendId, ...rangeBind),
      c.env.DB.prepare(
        `SELECT COUNT(*) AS co_games,
                COUNT(CASE WHEN ru_me.score > 0 THEN 1 END) AS my_wins,
                COUNT(CASE WHEN ru_me.score < 0 THEN 1 END) AS my_losses,
                COUNT(CASE WHEN ru_me.score > ru_fr.score THEN 1 END) AS my_beat_friend_count,
                ROUND(COALESCE(SUM(ru_me.score), 0), 2) AS my_net_score,
                ROUND(COALESCE(SUM(ru_fr.score), 0), 2) AS friend_net_score
         ${sharedRooms}`
      ).bind(user.id, friendId, ...rangeBind),

      c.env.DB
        .prepare(
          `SELECT
             ROUND(COALESCE(SUM(CASE WHEN t.from_user_id = ? AND t.to_user_id = ? THEN t.amount ELSE 0 END), 0), 2) as direct_given,
             ROUND(COALESCE(SUM(CASE WHEN t.from_user_id = ? AND t.to_user_id = ? THEN t.amount ELSE 0 END), 0), 2) as direct_received
           FROM transactions t
           JOIN rooms r ON t.room_id = r.id
           WHERE t.is_undone = 0
             AND r.status = 1
             ${rangeSql}
             AND ((t.from_user_id = ? AND t.to_user_id = ?) OR (t.from_user_id = ? AND t.to_user_id = ?))`
        )
        .bind(user.id, friendId, friendId, user.id, ...rangeBind, user.id, friendId, friendId, user.id)
    ]);

    const rooms = (coRoomsRes.results || []).map((r: any) => ({
      ...r,
      my_score: roundScore(r.my_score),
      friend_score: roundScore(r.friend_score)
    }));

    const totals = totalsRes.results[0];
    const coGames = Number(totals.co_games);
    const myWinRate = coGames > 0 ? Math.round(Number(totals.my_wins) * 100 / coGames) : 0;
    const direct = directRes.results[0];
    const directGiven = roundScore(direct.direct_given);
    const directReceived = roundScore(direct.direct_received);
    const directNet = roundScore(directReceived - directGiven);

    return jsonOk({
      range,
      friend,
      summary: {
        ...totals,
        my_win_rate: myWinRate,
        direct_given: directGiven,
        direct_received: directReceived,
        direct_net: directNet
      },
      rooms
    });
  } catch (err) {
    return handleRouteError(err, '获取战友交手详情失败');
  }
});

// 6.2 获取当前用户设置的所有好友备注
userRoutes.get('/api/user/remarks', async (c) => {
  try {
    await ensureSchema(c.env.DB);
    const user = await authenticateUser(c.req.raw, c.env);
    const res = await c.env.DB
      .prepare('SELECT target_user_id, remark FROM user_remarks WHERE owner_user_id = ?')
      .bind(user.id)
      .all<{ target_user_id: number; remark: string }>();
    return jsonOk({ remarks: buildRemarksMap(res.results) });
  } catch (err) {
    return handleRouteError(err, '获取好友备注失败');
  }
});

// 6.3 设置、修改或清除好友备注（传空字符串表示清除，恢复显示对方原微信昵称）
userRoutes.post('/api/user/remark', async (c) => {
  try {
    await ensureSchema(c.env.DB);
    const user = await authenticateUser(c.req.raw, c.env);
    const body = await c.req.json().catch(() => ({} as Record<string, unknown>));

    const targetUserId = parsePositiveInt(body.target_user_id);
    if (!targetUserId) {
      return jsonErr(400, '缺少有效的好友ID');
    }
    if (targetUserId === user.id) {
      return jsonErr(400, '不能给自己设置好友备注');
    }

    const remark = typeof body.remark === 'string' ? body.remark.trim() : '';
    if (remark.length > 16) {
      return jsonErr(400, '好友备注最多 16 个字符');
    }

    const targetUser = await c.env.DB
      .prepare('SELECT id FROM users WHERE id = ? AND id > 0 AND COALESCE(is_guest, 0) = 0')
      .bind(targetUserId)
      .first<{ id: number }>();
    if (!targetUser) {
      return jsonErr(404, '目标好友不存在或不支持备注');
    }

    if (!remark) {
      await c.env.DB
        .prepare('DELETE FROM user_remarks WHERE owner_user_id = ? AND target_user_id = ?')
        .bind(user.id, targetUserId)
        .run();
    } else {
      await c.env.DB
        .prepare(
          `INSERT INTO user_remarks (owner_user_id, target_user_id, remark, updated_at)
           VALUES (?, ?, ?, CURRENT_TIMESTAMP)
           ON CONFLICT(owner_user_id, target_user_id)
           DO UPDATE SET remark = excluded.remark, updated_at = CURRENT_TIMESTAMP`
        )
        .bind(user.id, targetUserId, remark)
        .run();
    }

    return jsonOk({ target_user_id: targetUserId, remark });
  } catch (err) {
    return handleRouteError(err, '保存好友备注失败');
  }
});

// 7. 获取系统公开配置 (小程序端免登录，支持边缘短缓存 60 秒)
userRoutes.get('/api/config', async (c) => {
  try {
    await ensureSchema(c.env.DB);
    const configs = await getSystemConfigs(c.env.DB);
    return jsonOk(
      {
        announcement: configs.announcement,
        maintenance_mode: parseInt(configs.maintenance_mode || '0', 10) || 0
      },
      'public, max-age=30, s-maxage=60'
    );
  } catch (err) {
    if (err instanceof AppError) {
      return handleRouteError(err);
    }
    return handleRouteError(err, '获取系统配置失败');
  }
});
