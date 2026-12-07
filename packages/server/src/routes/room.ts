import { Hono } from 'hono';
import { ensureSchema } from '../db/schema';
import {
  autoSettleInactiveRooms,
  broadcastRoomUpdate,
  cleanupExpiredRooms,
  fetchRoomFullState,
  getPublicAssetBase,
  getSystemConfigs,
  getWechatAccessToken
} from '../services/room';
import type { AppEnv, RoomRow } from '../types';
import { authenticateUser } from '../utils/auth';
import {
  parseNonNegativeScore,
  parsePositiveInt,
  parsePositiveScore,
  roundScore
} from '../utils/math';
import { handleRouteError, jsonErr, jsonOk } from '../utils/response';

const ROOM_CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const ROOM_CODE_REGEX = /^[A-Z0-9]{6}$/;

export const roomRoutes = new Hono<AppEnv>();

// 1. 微信小程序码生成与 R2 缓存接口 (修复 catch 作用域并增加 access_token 缓存)
roomRoutes.get('/api/room/qrcode', async (c) => {
  const roomCode = (c.req.query('room_code') || '').trim().toUpperCase();
  const envVersion = c.req.query('env_version') || 'release';

  if (!roomCode || !ROOM_CODE_REGEX.test(roomCode)) {
    return jsonErr(400, '房间号格式无效');
  }

  const fallbackUrl = `https://api.qrserver.com/v1/create-qr-code/?size=280x280&data=${encodeURIComponent(
    `https://wx-score-room.carelife.top?room_code=${roomCode}`
  )}`;

  try {
    const appid = c.env.WX_APPID || '';
    const secret = c.env.WX_SECRET || '';
    const wechatEnv = ['develop', 'trial', 'release'].includes(envVersion) ? envVersion : 'release';

    const cacheKey = `qrcodes/${roomCode}_${wechatEnv}.png`;
    const originUrl = `${getPublicAssetBase(c.env)}/${cacheKey}`;

    const cachedObject = await c.env.AVATARS.head(cacheKey);
    if (cachedObject) {
      return jsonOk({ qrCodeUrl: originUrl });
    }

    if (!appid || !secret || appid.startsWith('test') || appid === 'touristappid') {
      return jsonOk({ qrCodeUrl: fallbackUrl });
    }

    const accessToken = await getWechatAccessToken(c.env);
    const qrcodeUrl = `https://api.weixin.qq.com/wxa/getwxacodeunlimit?access_token=${encodeURIComponent(accessToken)}`;
    const qrcodeRes = await fetch(qrcodeUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        scene: `code=${roomCode}`,
        page: 'pages/index/index',
        width: 280,
        check_path: false,
        env_version: wechatEnv
      })
    });

    const contentType = qrcodeRes.headers.get('content-type') || '';
    if (contentType.includes('json')) {
      const errJson = await qrcodeRes.json();
      throw new Error(`微信生成失败: ${JSON.stringify(errJson)}`);
    }

    const arrayBuffer = await qrcodeRes.arrayBuffer();
    await c.env.AVATARS.put(cacheKey, arrayBuffer, {
      httpMetadata: {
        contentType: 'image/png',
        cacheControl: 'public, max-age=2592000, immutable'
      }
    });

    return jsonOk({ qrCodeUrl: originUrl });
  } catch (err) {
    console.error('[QRCode] 微信生成小程序码失败，执行安全降级:', err);
    return jsonOk({ qrCodeUrl: fallbackUrl });
  }
});

// 2. 创建房间并自动加入
roomRoutes.post('/api/room/create', async (c) => {
  try {
    await ensureSchema(c.env.DB);
    const user = await authenticateUser(c.req.raw, c.env.DB);
    const body = await c.req.json().catch(() => ({} as Record<string, unknown>));

    const configs = await getSystemConfigs(c.env.DB);
    if (configs.maintenance_mode === '1') {
      return jsonErr(403, '系统处于维护中，暂停创建房间！');
    }

    if (c.executionCtx?.waitUntil) {
      c.executionCtx.waitUntil(cleanupExpiredRooms(c.env.DB).catch((e) => console.error('被动清理过期房间失败', e)));
      c.executionCtx.waitUntil(autoSettleInactiveRooms(c.env.DB, c.env.ROOM_DO));
    } else {
      cleanupExpiredRooms(c.env.DB).catch((e) => console.error('被动清理过期房间失败', e));
      autoSettleInactiveRooms(c.env.DB, c.env.ROOM_DO).catch((e) => console.error('被动自动结算失败', e));
    }

    // 同步用户昵称头像（保留已有头像不被空值覆盖）
    const nickname = typeof body.nickname === 'string' ? body.nickname.trim() : '';
    const avatarUrl = typeof body.avatar_url === 'string' && body.avatar_url.trim()
      ? body.avatar_url.trim()
      : null;
    if (nickname) {
      await c.env.DB
        .prepare('UPDATE users SET nickname = ?, avatar_url = COALESCE(?, avatar_url) WHERE id = ?')
        .bind(nickname.slice(0, 24), avatarUrl, user.id)
        .run();
    }

    const forceNew = body.force_new === true;

    // 先处理 forceNew 清理单人空房，再校验活跃房间上限，避免刚好卡在上限时无法重开
    if (forceNew) {
      const existingSingleRoom = await c.env.DB
        .prepare(
          `SELECT id FROM rooms
           WHERE owner_id = ?
             AND status = 0
             AND (SELECT COUNT(1) FROM room_users ru WHERE ru.room_id = rooms.id) <= 1
           ORDER BY id DESC
           LIMIT 1`
        )
        .bind(user.id)
        .first<{ id: number }>();

      if (existingSingleRoom) {
        await c.env.DB.batch([
          c.env.DB.prepare('DELETE FROM transactions WHERE room_id = ?').bind(existingSingleRoom.id),
          c.env.DB.prepare('DELETE FROM room_users WHERE room_id = ?').bind(existingSingleRoom.id),
          c.env.DB.prepare('DELETE FROM rooms WHERE id = ?').bind(existingSingleRoom.id)
        ]);
      }
    } else {
      // 检查是否已有进行中的房间
      const existingRoom = await c.env.DB
        .prepare(
          `SELECT r.id, r.room_code, r.created_at,
                  (SELECT COUNT(1) FROM room_users ru_cnt WHERE ru_cnt.room_id = r.id) as player_count,
                  CAST((strftime('%s', 'now') - strftime('%s', r.created_at)) / 60 AS INTEGER) as age_minutes
           FROM rooms r
           JOIN room_users ru ON r.id = ru.room_id
           WHERE ru.user_id = ?
             AND r.status = 0
           ORDER BY r.id DESC
           LIMIT 1`
        )
        .bind(user.id)
        .first<any>();

      if (existingRoom) {
        let expireMinutes = 0;
        if ((existingRoom.player_count || 0) <= 1) {
          let ageMinutes = existingRoom.age_minutes;
          if (typeof ageMinutes !== 'number' || Number.isNaN(ageMinutes)) {
            ageMinutes = 0;
            if (existingRoom.created_at) {
              const createdAt = new Date(existingRoom.created_at.replace(' ', 'T') + 'Z');
              ageMinutes = Math.floor((Date.now() - createdAt.getTime()) / (1000 * 60));
            }
          }
          expireMinutes = Math.max(0, 30 - ageMinutes);
        }

        return jsonOk({
          status: 'existing_single_room',
          room_id: existingRoom.id,
          room_code: existingRoom.room_code,
          expire_minutes: expireMinutes
        });
      }
    }

    // 统一按系统配置校验活跃房间上限
    const maxRooms = Math.max(1, parseInt(configs.max_active_rooms || '5', 10) || 5);
    const activeRoomsCountRes = await c.env.DB
      .prepare('SELECT COUNT(1) as count FROM rooms WHERE owner_id = ? AND status = 0')
      .bind(user.id)
      .first<{ count: number }>();
    const activeRoomsCount = activeRoomsCountRes?.count || 0;
    if (activeRoomsCount >= maxRooms) {
      return jsonErr(
        400,
        `您当前已有 ${activeRoomsCount} 个进行中的房间，达到系统限制（最大 ${maxRooms} 个），请先结算历史房间！`
      );
    }

    // 生成 6 位不重复房间号
    let roomCode = '';
    for (let attempt = 0; attempt < 30; attempt++) {
      let tempCode = '';
      for (let j = 0; j < 6; j++) {
        tempCode += ROOM_CODE_CHARS.charAt(Math.floor(Math.random() * ROOM_CODE_CHARS.length));
      }
      const existing = await c.env.DB
        .prepare('SELECT id FROM rooms WHERE room_code = ?')
        .bind(tempCode)
        .first();
      if (!existing) {
        roomCode = tempCode;
        break;
      }
    }

    if (!roomCode) {
      return jsonErr(500, '生成房间号失败，请稍后重试');
    }

    const createResult = await c.env.DB
      .prepare('INSERT INTO rooms (room_code, owner_id, version, status) VALUES (?, ?, 1, 0)')
      .bind(roomCode, user.id)
      .run();

    const roomId = createResult.meta.last_row_id;
    await c.env.DB
      .prepare('INSERT INTO room_users (room_id, user_id, score) VALUES (?, ?, 0)')
      .bind(roomId, user.id)
      .run();

    const room = await c.env.DB
      .prepare('SELECT * FROM rooms WHERE id = ?')
      .bind(roomId)
      .first<RoomRow>();

    return jsonOk(room);
  } catch (err) {
    return handleRouteError(err, '创建房间失败');
  }
});

// 3. 加入房间
roomRoutes.post('/api/room/join', async (c) => {
  try {
    await ensureSchema(c.env.DB);
    const user = await authenticateUser(c.req.raw, c.env.DB);
    const body = await c.req.json().catch(() => ({} as Record<string, unknown>));

    const configs = await getSystemConfigs(c.env.DB);
    if (configs.maintenance_mode === '1') {
      return jsonErr(403, '系统处于维护中，暂停加入房间！');
    }

    const roomCode = typeof body.room_code === 'string' ? body.room_code.trim().toUpperCase() : '';
    if (!roomCode) {
      return jsonErr(400, '房间号不能为空');
    }

    const nickname = typeof body.nickname === 'string' ? body.nickname.trim() : '';
    const avatarUrl = typeof body.avatar_url === 'string' && body.avatar_url.trim()
      ? body.avatar_url.trim()
      : null;
    if (nickname) {
      await c.env.DB
        .prepare('UPDATE users SET nickname = ?, avatar_url = COALESCE(?, avatar_url) WHERE id = ?')
        .bind(nickname.slice(0, 24), avatarUrl, user.id)
        .run();
    }

    const room = await c.env.DB
      .prepare('SELECT * FROM rooms WHERE room_code = ?')
      .bind(roomCode)
      .first<RoomRow>();

    if (!room) {
      return jsonErr(404, '房间不存在，可能已过期释放');
    }

    // 检查是否已超 30 分钟的单人空置过期房，若是则立即释放
    if (room.status === 0) {
      const expiredCheck = await c.env.DB
        .prepare(
          `SELECT 1 as expired FROM rooms
           WHERE id = ?
             AND status = 0
             AND created_at < datetime('now', '-30 minutes')
             AND (SELECT COUNT(1) FROM room_users ru WHERE ru.room_id = rooms.id) <= 1`
        )
        .bind(room.id)
        .first<{ expired: number }>();

      if (expiredCheck) {
        await c.env.DB.batch([
          c.env.DB.prepare('DELETE FROM transactions WHERE room_id = ?').bind(room.id),
          c.env.DB.prepare('DELETE FROM room_users WHERE room_id = ?').bind(room.id),
          c.env.DB.prepare('DELETE FROM rooms WHERE id = ?').bind(room.id)
        ]);
        return jsonErr(404, '该房间已超过30分钟未开始，已自动过期释放');
      }
    }

    const member = await c.env.DB
      .prepare('SELECT score FROM room_users WHERE room_id = ? AND user_id = ?')
      .bind(room.id, user.id)
      .first();

    if (room.status === 1 && !member) {
      return jsonErr(403, '该房间对局已结算结束');
    }

    if (!member) {
      await c.env.DB.batch([
        c.env.DB
          .prepare('INSERT OR IGNORE INTO room_users (room_id, user_id, score) VALUES (?, ?, 0)')
          .bind(room.id, user.id),
        c.env.DB.prepare('UPDATE rooms SET version = version + 1 WHERE id = ?').bind(room.id)
      ]);
      await broadcastRoomUpdate(room.id, c.env.DB, c.env.ROOM_DO);
    }

    return jsonOk(room);
  } catch (err) {
    return handleRouteError(err, '加入房间失败');
  }
});

// 4. 设置/修改茶水钱（校验房间成员身份 + 房间状态 + 数值合法性）
roomRoutes.post('/api/room/set-tea', async (c) => {
  try {
    await ensureSchema(c.env.DB);
    const user = await authenticateUser(c.req.raw, c.env.DB);
    const body = await c.req.json().catch(() => ({} as Record<string, unknown>));

    const roomId = parsePositiveInt(body.room_id);
    const totalTea = parseNonNegativeScore(body.total_tea_money);
    const perTxTea = parseNonNegativeScore(body.tea_money_per_tx);
    const teaMode = body.tea_mode === 1 ? 1 : 0;

    if (!roomId) {
      return jsonErr(400, '缺失有效的房间ID');
    }
    if (totalTea === null || perTxTea === null) {
      return jsonErr(400, '茶水金额参数无效');
    }
    if (teaMode === 0 && totalTea > 0 && perTxTea > totalTea) {
      return jsonErr(400, '每笔扣除不能大于总茶水钱');
    }
    if (teaMode === 1 && perTxTea > 100) {
      return jsonErr(400, '百分比扣除比例不能超过 100%');
    }

    const [room, member] = await Promise.all([
      c.env.DB.prepare('SELECT id, status FROM rooms WHERE id = ?').bind(roomId).first<RoomRow>(),
      c.env.DB
        .prepare('SELECT 1 FROM room_users WHERE room_id = ? AND user_id = ?')
        .bind(roomId, user.id)
        .first()
    ]);

    if (!room) {
      return jsonErr(404, '房间不存在');
    }
    if (!member) {
      return jsonErr(403, '您不是该房间成员，无权修改茶水设置');
    }
    if (room.status === 1) {
      return jsonErr(403, '房间对局已结算锁定');
    }

    await c.env.DB
      .prepare(
        'UPDATE rooms SET total_tea_money = ?, tea_money_per_tx = ?, tea_mode = ?, version = version + 1 WHERE id = ? AND status = 0'
      )
      .bind(totalTea, perTxTea, teaMode, roomId)
      .run();

    await broadcastRoomUpdate(roomId, c.env.DB, c.env.ROOM_DO);
    return jsonOk({ status: 'ok' });
  } catch (err) {
    return handleRouteError(err, '设置茶水失败');
  }
});

// 5. 记分（强制付款人为当前登录用户、校验房间成员关系、ROUND 规避浮点累计误差）
roomRoutes.post('/api/room/score', async (c) => {
  try {
    await ensureSchema(c.env.DB);
    const user = await authenticateUser(c.req.raw, c.env.DB);
    const body = await c.req.json().catch(() => ({} as Record<string, unknown>));

    const roomId = parsePositiveInt(body.room_id);
    const amount = parsePositiveScore(body.amount);
    const rawToUserId = body.to_user_id === 0 || body.to_user_id === '0' ? 0 : parsePositiveInt(body.to_user_id);
    const deductTea = Boolean(body.deduct_tea);

    if (!roomId) {
      return jsonErr(400, '缺失有效的房间ID');
    }
    if (amount === null) {
      return jsonErr(400, '输入分值必须为合理正数');
    }
    if (rawToUserId === null) {
      return jsonErr(400, '得分人参数无效');
    }

    // 强制锁死付款人为当前鉴权通过的登录用户，杜绝代扣分越权
    const fromUserId = user.id;
    const isPureTea = rawToUserId === 0 || rawToUserId === fromUserId;

    const [room, fromMember] = await Promise.all([
      c.env.DB.prepare('SELECT * FROM rooms WHERE id = ?').bind(roomId).first<RoomRow>(),
      c.env.DB
        .prepare('SELECT 1 FROM room_users WHERE room_id = ? AND user_id = ?')
        .bind(roomId, fromUserId)
        .first()
    ]);

    if (!room) {
      return jsonErr(404, '房间不存在');
    }
    if (room.status === 1) {
      return jsonErr(403, '房间对局已结算锁定');
    }
    if (!fromMember) {
      return jsonErr(403, '您尚未加入该房间，无法记分');
    }

    if (isPureTea) {
      if (room.total_tea_money <= 0) {
        return jsonErr(400, '本房间未设置茶水规则，无需缴纳');
      }
      const remainingTea = roundScore(room.total_tea_money - room.accumulated_tea_money);
      if (remainingTea <= 0) {
        return jsonErr(400, '本房间茶水费已收齐，无需缴纳');
      }

      const actualTea = roundScore(Math.min(amount, remainingTea));

      // 确保 id = 0 的系统虚拟茶水金库存在（外键兼容）
      await c.env.DB
        .prepare(
          "INSERT OR IGNORE INTO users (id, openid, nickname, avatar_url, status) VALUES (0, 'system_tea_vault', '茶水金库', '', 1)"
        )
        .run();

      await c.env.DB.batch([
        c.env.DB
          .prepare('UPDATE room_users SET score = ROUND(score - ?, 2) WHERE room_id = ? AND user_id = ?')
          .bind(actualTea, roomId, fromUserId),
        c.env.DB
          .prepare(
            'UPDATE rooms SET accumulated_tea_money = ROUND(accumulated_tea_money + ?, 2), version = version + 1 WHERE id = ?'
          )
          .bind(actualTea, roomId),
        c.env.DB
          .prepare(
            'INSERT INTO transactions (room_id, from_user_id, to_user_id, amount, tea_deducted, is_undone) VALUES (?, ?, 0, ?, ?, 0)'
          )
          .bind(roomId, fromUserId, actualTea, actualTea)
      ]);

      await broadcastRoomUpdate(roomId, c.env.DB, c.env.ROOM_DO);
      return jsonOk({ status: 'ok' });
    }

    // 普通记分：校验收款人也在房间内
    const toMember = await c.env.DB
      .prepare('SELECT 1 FROM room_users WHERE room_id = ? AND user_id = ?')
      .bind(roomId, rawToUserId)
      .first();

    if (!toMember) {
      return jsonErr(400, '得分玩家不在当前房间内');
    }

    let teaDeducted = 0;
    if (deductTea && room.tea_money_per_tx > 0) {
      const remainingTea = roundScore(room.total_tea_money - room.accumulated_tea_money);
      if (remainingTea > 0) {
        const rawTea =
          room.tea_mode === 1
            ? amount * (room.tea_money_per_tx / 100)
            : room.tea_money_per_tx;
        teaDeducted = roundScore(Math.min(rawTea, remainingTea, amount));
      }
    }

    const finalScoreChange = roundScore(amount - teaDeducted);

    const statements: D1PreparedStatement[] = [
      c.env.DB
        .prepare('UPDATE room_users SET score = ROUND(score - ?, 2) WHERE room_id = ? AND user_id = ?')
        .bind(amount, roomId, fromUserId),
      c.env.DB
        .prepare('UPDATE room_users SET score = ROUND(score + ?, 2) WHERE room_id = ? AND user_id = ?')
        .bind(finalScoreChange, roomId, rawToUserId),
      c.env.DB
        .prepare(
          'INSERT INTO transactions (room_id, from_user_id, to_user_id, amount, tea_deducted, is_undone) VALUES (?, ?, ?, ?, ?, 0)'
        )
        .bind(roomId, fromUserId, rawToUserId, amount, teaDeducted),
      c.env.DB
        .prepare(
          teaDeducted > 0
            ? 'UPDATE rooms SET accumulated_tea_money = ROUND(accumulated_tea_money + ?, 2), version = version + 1 WHERE id = ?'
            : 'UPDATE rooms SET version = version + 1 WHERE id = ?'
        )
        .bind(...(teaDeducted > 0 ? [teaDeducted, roomId] : [roomId]))
    ];

    await c.env.DB.batch(statements);
    await broadcastRoomUpdate(roomId, c.env.DB, c.env.ROOM_DO);
    return jsonOk({ status: 'ok' });
  } catch (err) {
    return handleRouteError(err, '记分操作失败');
  }
});

// 6. 撤销记分（鉴权校验 + 原子防并发重复回滚）
roomRoutes.post('/api/room/undo', async (c) => {
  try {
    await ensureSchema(c.env.DB);
    const user = await authenticateUser(c.req.raw, c.env.DB);
    const body = await c.req.json().catch(() => ({} as Record<string, unknown>));

    const roomId = parsePositiveInt(body.room_id);
    const transactionId = parsePositiveInt(body.transaction_id);

    if (!roomId || !transactionId) {
      return jsonErr(400, '缺少有效的房间或交易参数');
    }

    const [tx, room] = await Promise.all([
      c.env.DB
        .prepare('SELECT * FROM transactions WHERE id = ? AND room_id = ?')
        .bind(transactionId, roomId)
        .first<any>(),
      c.env.DB.prepare('SELECT * FROM rooms WHERE id = ?').bind(roomId).first<RoomRow>()
    ]);

    if (!room) {
      return jsonErr(404, '房间不存在');
    }
    if (room.status === 1) {
      return jsonErr(403, '房间已结算，不可撤销');
    }
    if (!tx) {
      return jsonErr(404, '交易记录不存在');
    }
    if (tx.is_undone === 1) {
      return jsonErr(400, '该交易记录已被撤销');
    }

    // 权限校验：普通交易仅收款人或房主可撤销；纯交茶水仅缴纳人或房主可撤销
    const isOwner = room.owner_id === user.id;
    const isPureTeaTx = !tx.to_user_id || tx.to_user_id === 0;
    const hasPermission = isOwner || (isPureTeaTx ? tx.from_user_id === user.id : tx.to_user_id === user.id);

    if (!hasPermission) {
      return jsonErr(403, '仅收款人或房主可撤销该笔记录');
    }

    // 先做原子条件抢占，避免并发双击导致重复回滚分数
    const claimRes = await c.env.DB
      .prepare('UPDATE transactions SET is_undone = 1 WHERE id = ? AND room_id = ? AND is_undone = 0')
      .bind(transactionId, roomId)
      .run();

    if (!claimRes.meta || claimRes.meta.changes === 0) {
      return jsonErr(400, '该交易记录已被撤销');
    }

    const originalAmount = roundScore(tx.amount);
    const teaDeducted = roundScore(tx.tea_deducted);
    const finalScoreChange = roundScore(originalAmount - teaDeducted);

    const statements: D1PreparedStatement[] = [
      c.env.DB
        .prepare('UPDATE room_users SET score = ROUND(score + ?, 2) WHERE room_id = ? AND user_id = ?')
        .bind(originalAmount, roomId, tx.from_user_id),
      c.env.DB
        .prepare(
          teaDeducted > 0
            ? 'UPDATE rooms SET accumulated_tea_money = MAX(0, ROUND(accumulated_tea_money - ?, 2)), version = version + 1 WHERE id = ?'
            : 'UPDATE rooms SET version = version + 1 WHERE id = ?'
        )
        .bind(...(teaDeducted > 0 ? [teaDeducted, roomId] : [roomId]))
    ];

    if (!isPureTeaTx) {
      statements.push(
        c.env.DB
          .prepare('UPDATE room_users SET score = ROUND(score - ?, 2) WHERE room_id = ? AND user_id = ?')
          .bind(finalScoreChange, roomId, tx.to_user_id)
      );
    }

    await c.env.DB.batch(statements);
    await broadcastRoomUpdate(roomId, c.env.DB, c.env.ROOM_DO);

    return jsonOk({ status: 'ok' });
  } catch (err) {
    return handleRouteError(err, '撤销失败');
  }
});

// 7. 智能对账同步（校验当前用户必须是房间成员，防止越权读取他人房间）
roomRoutes.get('/api/room/poll', async (c) => {
  try {
    await ensureSchema(c.env.DB);
    const user = await authenticateUser(c.req.raw, c.env.DB);

    const roomId = parsePositiveInt(c.req.query('room_id'));
    const localVersion = parseInt(c.req.query('local_version') || '0', 10) || 0;

    if (!roomId) {
      return jsonErr(400, '缺失房间ID');
    }

    const [room, member] = await Promise.all([
      c.env.DB.prepare('SELECT id, version FROM rooms WHERE id = ?').bind(roomId).first<RoomRow>(),
      c.env.DB
        .prepare('SELECT has_viewed_settle FROM room_users WHERE room_id = ? AND user_id = ?')
        .bind(roomId, user.id)
        .first<{ has_viewed_settle: number }>()
    ]);

    if (!room) {
      return jsonErr(404, '房间不存在');
    }
    if (!member) {
      return jsonErr(403, '您不是该房间成员，无权查看账单');
    }

    const hasViewedSettle = member.has_viewed_settle || 0;

    if (room.version === localVersion) {
      return jsonOk({
        has_update: false,
        room: null,
        players: null,
        transactions: null,
        has_viewed_settle: hasViewedSettle
      });
    }

    const fullState = await fetchRoomFullState(c.env.DB, roomId);
    if (!fullState) {
      return jsonErr(404, '房间不存在');
    }

    return jsonOk({
      has_update: true,
      room: fullState.room,
      players: fullState.players,
      transactions: fullState.transactions,
      has_viewed_settle: hasViewedSettle
    });
  } catch (err) {
    return handleRouteError(err, '同步失败');
  }
});

// 8. 房主结算对局
roomRoutes.post('/api/room/settle', async (c) => {
  try {
    await ensureSchema(c.env.DB);
    const user = await authenticateUser(c.req.raw, c.env.DB);
    const body = await c.req.json().catch(() => ({} as Record<string, unknown>));
    const roomId = parsePositiveInt(body.room_id);

    if (!roomId) {
      return jsonErr(400, '缺失房间ID');
    }

    const room = await c.env.DB
      .prepare('SELECT id, owner_id, status FROM rooms WHERE id = ?')
      .bind(roomId)
      .first<RoomRow>();

    if (!room) {
      return jsonErr(404, '房间不存在');
    }
    if (room.owner_id !== user.id) {
      return jsonErr(403, '只有房主才可以进行游戏结算');
    }
    if (room.status === 1) {
      return jsonOk({ status: 'ok' });
    }

    const [playersCount, validTxCount] = await Promise.all([
      c.env.DB.prepare('SELECT COUNT(1) as count FROM room_users WHERE room_id = ?').bind(roomId).first<{ count: number }>(),
      c.env.DB
        .prepare('SELECT COUNT(1) as count FROM transactions WHERE room_id = ? AND is_undone = 0')
        .bind(roomId)
        .first<{ count: number }>()
    ]);

    if (!playersCount || playersCount.count <= 1) {
      return jsonErr(400, '房间内仅有一名玩家，无法结算游戏');
    }
    if (!validTxCount || validTxCount.count === 0) {
      return jsonErr(400, '房间内暂无有效记账记录，无法结算');
    }

    await c.env.DB
      .prepare('UPDATE rooms SET status = 1, version = version + 1 WHERE id = ? AND status = 0')
      .bind(roomId)
      .run();

    if (c.executionCtx?.waitUntil) {
      c.executionCtx.waitUntil(broadcastRoomUpdate(roomId, c.env.DB, c.env.ROOM_DO));
    } else {
      broadcastRoomUpdate(roomId, c.env.DB, c.env.ROOM_DO).catch((e) => console.error('广播结算通知失败', e));
    }

    return jsonOk({ status: 'ok' });
  } catch (err) {
    return handleRouteError(err, '结算失败');
  }
});

// 9. 玩家确认查看结算单
roomRoutes.post('/api/room/view-settle', async (c) => {
  try {
    await ensureSchema(c.env.DB);
    const user = await authenticateUser(c.req.raw, c.env.DB);
    const body = await c.req.json().catch(() => ({} as Record<string, unknown>));
    const roomId = parsePositiveInt(body.room_id);

    if (!roomId) {
      return jsonErr(400, '缺失房间ID');
    }

    await c.env.DB
      .prepare('UPDATE room_users SET has_viewed_settle = 1 WHERE room_id = ? AND user_id = ?')
      .bind(roomId, user.id)
      .run();

    return jsonOk({ status: 'ok' });
  } catch (err) {
    return handleRouteError(err, '操作失败');
  }
});

// 9.1 房主删除自己的房间（严格校验仅房主可删除）
roomRoutes.post('/api/room/delete', async (c) => {
  try {
    await ensureSchema(c.env.DB);
    const user = await authenticateUser(c.req.raw, c.env.DB);
    const body = await c.req.json().catch(() => ({} as Record<string, unknown>));
    const roomId = parsePositiveInt(body.room_id);

    if (!roomId) {
      return jsonErr(400, '缺失有效的房间ID');
    }

    const room = await c.env.DB
      .prepare('SELECT id, owner_id FROM rooms WHERE id = ?')
      .bind(roomId)
      .first<{ id: number; owner_id: number }>();

    if (!room) {
      return jsonErr(404, '房间不存在或已被删除');
    }

    if (room.owner_id !== user.id) {
      return jsonErr(403, '只有房主才可以删除该房间');
    }

    await c.env.DB.batch([
      c.env.DB.prepare('DELETE FROM transactions WHERE room_id = ?').bind(roomId),
      c.env.DB.prepare('DELETE FROM room_users WHERE room_id = ?').bind(roomId),
      c.env.DB.prepare('DELETE FROM rooms WHERE id = ?').bind(roomId)
    ]);

    return jsonOk({ success: true });
  } catch (err) {
    return handleRouteError(err, '删除房间失败');
  }
});

// 10. 手动触发房间实时同步广播（校验成员身份并自增版本号）
roomRoutes.post('/api/room/broadcast-update', async (c) => {
  try {
    await ensureSchema(c.env.DB);
    const user = await authenticateUser(c.req.raw, c.env.DB);
    const body = await c.req.json().catch(() => ({} as Record<string, unknown>));
    const roomId = parsePositiveInt(body.room_id);

    if (!roomId) {
      return jsonErr(400, '缺失房间ID');
    }

    const member = await c.env.DB
      .prepare('SELECT 1 FROM room_users WHERE room_id = ? AND user_id = ?')
      .bind(roomId, user.id)
      .first();
    if (!member) {
      return jsonErr(403, '您不是该房间成员');
    }

    await c.env.DB.prepare('UPDATE rooms SET version = version + 1 WHERE id = ?').bind(roomId).run();
    await broadcastRoomUpdate(roomId, c.env.DB, c.env.ROOM_DO);
    return jsonOk({ status: 'ok' });
  } catch (err) {
    return handleRouteError(err, '同步广播失败');
  }
});

// 11. WebSocket 握手代理端点 (含封禁校验与房间成员校验)
roomRoutes.get('/api/room/ws', async (c) => {
  await ensureSchema(c.env.DB);
  const roomId = parsePositiveInt(c.req.query('room_id'));
  const token = (c.req.query('token') || '').trim();

  if (!roomId || !token || token === 'system_tea_vault') {
    return c.text('Missing or invalid room_id/token', 400);
  }

  let user: { id: number; status?: number } | null = null;
  try {
    user = await c.env.DB
      .prepare('SELECT id, status FROM users WHERE openid = ? AND id > 0')
      .bind(token)
      .first<{ id: number; status?: number }>();
  } catch {
    return c.text('Unauthorized', 401);
  }

  if (!user) {
    return c.text('Unauthorized', 401);
  }
  if (user.status === 0) {
    return c.text('Account Banned', 403);
  }

  const member = await c.env.DB
    .prepare('SELECT 1 FROM room_users WHERE room_id = ? AND user_id = ?')
    .bind(roomId, user.id)
    .first();

  if (!member) {
    return c.text('Forbidden', 403);
  }

  const id = c.env.ROOM_DO.idFromName(String(roomId));
  const stub = c.env.ROOM_DO.get(id);

  const wsUrl = new URL(c.req.raw.url);
  wsUrl.searchParams.set('user_id', String(user.id));
  const newReq = new Request(wsUrl.toString(), c.req.raw);

  return stub.fetch(newReq);
});
