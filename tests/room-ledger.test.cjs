const { before, after, test } = require('node:test');
const assert = require('node:assert/strict');
const { createHash, randomBytes, randomUUID } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { createRequire } = require('node:module');
const { resolve } = require('node:path');

const server = resolve(__dirname, '../packages/server');
const serverRequire = createRequire(resolve(server, 'package.json'));
const { Miniflare } = serverRequire('miniflare');
const { buildSync } = serverRequire('esbuild');
let mf;
let db;
let workerOptions;
const tokens = {};

async function initializeDatabase(database) {
  const schema = readFileSync(resolve(server, 'schema.sql'), 'utf8').split(';').filter(s => s.trim());
  await database.batch(schema.map(sql => database.prepare(sql)));
}

before(async () => {
  const build = buildSync({ entryPoints: [resolve(server, 'src/index.ts')], bundle: true, format: 'esm', write: false });
  workerOptions = {
    modules: true, script: build.outputFiles[0].text, compatibilityDate: '2023-05-18',
    d1Databases: ['DB'], r2Buckets: ['AVATARS'], durableObjects: { ROOM_DO: 'RoomDO' },
    bindings: { WX_APPID: 'local-fixture', WX_SECRET: 'local-fixture' },
    outboundService(request) {
      const url = new URL(request.url);
      assert.equal(url.pathname, '/sns/jscode2session');
      if (url.searchParams.get('js_code') !== 'fixture-code') return Response.json({ errcode: 40029 });
      return Response.json({ openid: 'player1' });
    }
  };
  mf = new Miniflare(workerOptions);
  db = await mf.getD1Database('DB');
  await initializeDatabase(db);
  for (const id of [1, 2, 3]) {
    const token = randomBytes(32).toString('base64url');
    tokens[id] = token;
    await db.batch([
      db.prepare('INSERT INTO users(id, openid, nickname) VALUES (?, ?, ?)').bind(id, 'player' + id, 'Player ' + id),
      db.prepare('INSERT INTO user_sessions(token_hash, user_id, expires_at) VALUES (?, ?, unixepoch() + 3600)')
        .bind(createHash('sha256').update(token).digest('base64url'), id)
    ]);
  }
});

after(async () => { if (mf) await mf.dispose(); });

async function loginAt(worker, origin, code) {
  const res = await worker.dispatchFetch(origin + '/api/user/login', {
    method: 'POST', body: JSON.stringify({ code })
  });
  return res.json();
}

test('默认拒绝测试登录，微信校验失败也不会签发会话', async () => {
  const before = await db.prepare('SELECT COUNT(*) AS n FROM user_sessions').first('n');
  for (const code of ['test_fixture', 'the code is a mock one', 'invalid-fixture']) {
    const result = await loginAt(mf, 'http://localhost', code);
    assert.equal(result.code, 400);
    assert.equal(result.data, null);
  }
  assert.equal(await db.prepare('SELECT COUNT(*) AS n FROM user_sessions').first('n'), before);
});

test('显式开启本地联调时仅回环地址可使用测试账号，其他地址拒绝其会话', async () => {
  const local = new Miniflare({ ...workerOptions, bindings: { ALLOW_LOCAL_MOCK_LOGIN: 'true' } });
  try {
    await initializeDatabase(await local.getD1Database('DB'));
    const publicOrigin = 'https://worker.example';
    const unavailable = await loginAt(local, publicOrigin, 'fixture-code');
    assert.equal(unavailable.code, 503);
    assert.equal(unavailable.data, null);
    assert.equal((await loginAt(local, publicOrigin, 'test_fixture')).code, 400);

    const { data } = await loginAt(local, 'http://127.0.0.1', 'test_fixture');
    const headers = { authorization: 'Bearer ' + data.token };
    const localMe = await local.dispatchFetch('http://localhost/api/user/me', { headers });
    assert.equal((await localMe.json()).data.id, data.user.id);
    const publicMe = await local.dispatchFetch(publicOrigin + '/api/user/me', { headers });
    assert.equal((await publicMe.json()).code, 401);
    const socket = await local.dispatchFetch(publicOrigin + '/api/room/ws?room_id=1&token=' + data.token);
    assert.equal(socket.status, 401);
  } finally {
    await local.dispose();
  }
});

test('旧账号登录后使用独立会话，上传头像使用随机文件名', async () => {
  const { data } = await loginAt(mf, 'http://local.test', 'fixture-code');
  assert.equal(data.user.id, 1);
  assert.notEqual(data.token, data.user.openid);
  const me = async (token) => {
    const res = await mf.dispatchFetch('http://local.test/api/user/me', { headers: { authorization: 'Bearer ' + token } });
    assert.equal(res.status, 200);
    return res.json();
  };
  assert.equal((await me(data.user.openid)).code, 401);
  assert.equal((await me(data.token)).data.id, 1);
  const form = new FormData();
  form.set('file', new File(['fixture'], 'avatar.png', { type: 'image/png' }));
  const upload = await mf.dispatchFetch('http://local.test/api/upload', {
    method: 'POST', headers: { authorization: 'Bearer ' + data.token }, body: form
  });
  const key = new URL((await upload.json()).data.avatarUrl).pathname.slice(1);
  assert.match(key, /^avatars\/[a-f0-9-]{36}\.png$/);
  assert.ok(await (await mf.getR2Bucket('AVATARS')).head(key));
  const sessionHash = createHash('sha256').update(data.token).digest('base64url');
  await db.prepare('UPDATE user_sessions SET expires_at = 0 WHERE token_hash = ?').bind(sessionHash).run();
  assert.equal((await me(data.token)).code, 401);
});

test('战友汇总覆盖所选范围全部有效对局，明细最多返回五十条', async () => {
  await db.batch([
    db.prepare("INSERT INTO users (id, openid, nickname) VALUES (72, 'fixture-friend', '战友')"),
    db.prepare(`WITH RECURSIVE n(i) AS (VALUES (1) UNION ALL SELECT i + 1 FROM n WHERE i < 51)
      INSERT INTO rooms (id, room_code, owner_id, status, created_at)
      SELECT i + 1000, printf('F%05d', i), 3, 1,
             CASE WHEN i = 1 THEN datetime('now', '-2 years') ELSE CURRENT_TIMESTAMP END FROM n`),
    db.prepare(`INSERT INTO room_users (room_id, user_id, score)
      SELECT id, 3, -5 FROM rooms WHERE id BETWEEN 1001 AND 1051 UNION ALL
      SELECT id, 72, 5 FROM rooms WHERE id BETWEEN 1001 AND 1051`),
    db.prepare(`INSERT INTO transactions (room_id, from_user_id, to_user_id, amount)
      SELECT id, 3, 72, 5 FROM rooms WHERE id BETWEEN 1001 AND 1051`)
  ]);
  for (const [range, games, expectedScore] of [['all', 51, -255], ['year', 50, -250]]) {
    const res = await mf.dispatchFetch('http://local.test/api/user/friend-detail?friend_id=72&range=' + range, {
      headers: { authorization: 'Bearer ' + tokens[3] }
    });
    const { data } = await res.json();
    assert.equal(data.rooms.length, 50);
    assert.equal(data.summary.co_games, games);
    assert.equal(data.summary.my_losses, games);
    assert.equal(data.summary.my_net_score, expectedScore);
  }
});

async function room(id, members, old = false) {
  await db.batch([
    db.prepare("INSERT INTO rooms(id, room_code, owner_id, total_tea_money, tea_money_per_tx, created_at) VALUES (?, ?, 1, 1, 1, datetime('now', ?))")
      .bind(id, String(id).padStart(6, '0'), old ? '-2 days' : '+0 minutes'),
    ...members.map(user => db.prepare('INSERT INTO room_users(room_id, user_id) VALUES (?, ?)').bind(id, user))
  ]);
}

async function request(path, data, actor = 1) {
  const res = await mf.dispatchFetch('http://local.test/api/room/' + path, {
    method: 'POST', headers: { authorization: 'Bearer ' + tokens[actor], 'content-type': 'application/json' },
    body: JSON.stringify(data)
  });
  return res.json();
}

test('建房和房主入房一起提交，成员写入失败时不会残留空房或占用名额', async () => {
  const owned = () => db.prepare('SELECT id FROM rooms WHERE owner_id = 3 AND status = 0').raw();
  assert.deepEqual(await owned(), []);
  await db.prepare(`CREATE TRIGGER fail_owner_join BEFORE INSERT ON room_users
    WHEN NEW.user_id = 3 BEGIN SELECT RAISE(ABORT, 'test rollback'); END`).run();
  try {
    assert.equal((await request('create', {}, 3)).code, 500);
    assert.deepEqual(await owned(), []);
  } finally {
    await db.prepare('DROP TRIGGER fail_owner_join').run();
  }
  const { code, data } = await request('create', {}, 3);
  assert.equal(code, 0);
  assert.equal(data.owner_id, 3);
  assert.match(data.room_code, /^[A-Z0-9]{6}$/);
  assert.deepEqual(await owned(), [[data.id]]);
  assert.deepEqual(await db.prepare('SELECT user_id, score FROM room_users WHERE room_id = ?').bind(data.id).raw(), [[3, 0]]);
  assert.equal((await request('create', {}, 3)).data.room_id, data.id);
  await db.prepare("UPDATE rooms SET created_at = datetime('now', '-2 days') WHERE id = ?").bind(data.id).run();
  const replacement = (await request('create', {}, 3)).data;
  assert.equal(replacement.owner_id, 3);
  assert.notEqual(replacement.id, data.id);
  assert.deepEqual(await owned(), [[replacement.id]]);
});

test('百分比扣茶水按 0.01 分四舍五入，保留两位比例精度并受剩余额度限制', async () => {
  const cases = [
    // 记分、比例、茶水上限、应扣茶水、实得
    [82.1, 5, 10, 4.11, 77.99],
    [41.05, 10, 10, 4.11, 36.94],
    [0.3, 5, 10, 0.02, 0.28],
    [100, 12.34, 20, 12.34, 87.66],
    [0.04, 12.49, 10, 0, 0.04],
    [0.04, 12.5, 10, 0.01, 0.03],
    [82.1, 5, 0.02, 0.02, 82.08]
  ];
  for (const [index, [amount, rate, cap, tea, received]] of cases.entries()) {
    const roomId = 300 + index;
    await room(roomId, [1, 2]);
    assert.equal((await request('set-tea', {
      room_id: roomId, tea_mode: 1, tea_money_per_tx: rate, total_tea_money: cap
    })).code, 0);
    assert.equal((await request('score', {
      room_id: roomId, to_user_id: 2, amount, deduct_tea: true, request_id: randomUUID()
    })).code, 0);
    assert.deepEqual(await scoreState(roomId), { version: 3, tea, count: 1, scores: [-amount, received] });
  }
});

test('两笔同时记分只收一次剩余茶水，结算之后不能再写账', async () => {
  await room(10, [1, 2, 3]);
  const responses = await Promise.all([1, 2].map(actor => request('score', {
    room_id: 10, amount: 5, to_user_id: 3, deduct_tea: true
  }, actor)));
  assert.deepEqual(responses.map(r => r.code), [0, 0]);
  const amounts = () => db.prepare('SELECT accumulated_tea_money AS tea, version FROM rooms WHERE id = 10').first();
  const scores = () => db.prepare('SELECT score FROM room_users WHERE room_id = 10 ORDER BY user_id').raw();
  assert.deepEqual(await amounts(), { tea: 1, version: 3 });
  assert.deepEqual(await scores(), [[-5], [-5], [9]]);
  assert.equal((await request('settle', { room_id: 10 })).code, 0);
  assert.notEqual((await request('score', { room_id: 10, amount: 3, to_user_id: 2 })).code, 0);
  assert.deepEqual(await amounts(), { tea: 1, version: 4 });
  assert.deepEqual(await scores(), [[-5], [-5], [9]]);
});

async function scoreState(roomId) {
  const [room, count, scores] = await Promise.all([
    db.prepare('SELECT version, accumulated_tea_money AS tea FROM rooms WHERE id = ?').bind(roomId).first(),
    db.prepare('SELECT COUNT(*) AS n FROM transactions WHERE room_id = ?').bind(roomId).first('n'),
    db.prepare('SELECT score FROM room_users WHERE room_id = ? ORDER BY user_id').bind(roomId).raw()
  ]);
  return { ...room, count, scores: scores.map(([score]) => score) };
}

test('同编号并发记分和随后重发只入账一次，新编号仍可记相同分值', async () => {
  await room(210, [1, 2, 3]);
  const score = { room_id: 210, to_user_id: 2, amount: 8.55, deduct_tea: true, request_id: randomUUID() };
  const first = await Promise.all([request('score', score), request('score', score)]);
  assert.deepEqual(first.map(r => r.code), [0, 0]);
  assert.equal((await request('score', score)).code, 0);
  const once = { version: 2, tea: 1, count: 1, scores: [-8.55, 7.55, 0] };
  assert.deepEqual(await scoreState(210), once);

  for (const change of [{ amount: 9 }, { to_user_id: 3 }, { deduct_tea: false }]) {
    assert.equal((await request('score', { ...score, ...change })).code, 409);
  }
  assert.deepEqual(await scoreState(210), once);
  assert.equal((await request('score', { ...score, request_id: randomUUID() })).code, 0);
  assert.deepEqual(await scoreState(210), { version: 3, tea: 1, count: 2, scores: [-17.1, 16.1, 0] });
  assert.equal((await request('score', score, 3)).code, 0);
  assert.deepEqual(await scoreState(210), { version: 4, tea: 1, count: 3, scores: [-17.1, 24.65, -8.55] });
});

test('代虚拟牌友缴满茶水后可重试，撤销及结算后的旧编号不会重新改账', async () => {
  await room(211, [1, 2]);
  const guest = await request('guest/add', { room_id: 211, nickname: '代记测试' });
  assert.equal(guest.code, 0);
  const tea = { room_id: 211, from_user_id: guest.data.user_id, to_user_id: 0, amount: 5, request_id: randomUUID() };
  const gift = { ...tea, to_user_id: 2, amount: 3, request_id: randomUUID() };
  for (const payload of [tea, tea, gift, gift]) assert.equal((await request('score', payload)).code, 0);
  assert.equal((await request('score', { ...tea, to_user_id: tea.from_user_id, deduct_tea: true })).code, 0);
  assert.deepEqual(await scoreState(211), { version: 4, tea: 1, count: 2, scores: [0, 3, -4] });
  assert.equal((await request('score', { ...gift, from_user_id: 1 })).code, 409);
  const giftTx = await db.prepare('SELECT id FROM transactions WHERE room_id = 211 AND to_user_id = 2').first();
  const teaTx = await db.prepare('SELECT id FROM transactions WHERE room_id = 211 AND to_user_id = 0').first();
  // 房主不可越权撤销他人记分或代缴茶水；收分方本人可撤销给自己的记分
  assert.equal((await request('undo', { room_id: 211, transaction_id: teaTx.id }, 1)).code, 403);
  assert.equal((await request('undo', { room_id: 211, transaction_id: giftTx.id }, 1)).code, 403);
  assert.equal((await request('undo', { room_id: 211, transaction_id: giftTx.id }, 2)).code, 0);
  assert.equal((await request('score', gift)).code, 0);
  assert.deepEqual(await scoreState(211), { version: 5, tea: 1, count: 2, scores: [0, 0, -1] });
  assert.equal((await request('settle', { room_id: 211 })).code, 0);
  assert.equal((await request('score', tea)).code, 0);
  assert.deepEqual(await scoreState(211), { version: 6, tea: 1, count: 2, scores: [0, 0, -1] });
});

test('没有设置茶水上限时，历史茶水余额为负也不会生成新流水', async () => {
  await room(215, [1, 2]);
  await db.prepare('UPDATE rooms SET total_tea_money = 0, accumulated_tea_money = -1 WHERE id = 215').run();
  assert.equal((await request('score', { room_id: 215, to_user_id: 0, amount: 1, request_id: randomUUID() })).code, 400);
  assert.deepEqual(await scoreState(215), { version: 1, tea: -1, count: 0, scores: [0, 0] });
});

test('旧客户端不带请求编号时，连续两笔同分分别记账', async () => {
  await room(212, [1, 2]);
  const legacy = { room_id: 212, to_user_id: 2, amount: 2 };
  for (const invalidId of ['', null, 123, 'x'.repeat(129)]) {
    assert.equal((await request('score', { ...legacy, request_id: invalidId })).code, 400);
  }
  assert.equal((await request('score', legacy)).code, 0);
  assert.equal((await request('score', legacy)).code, 0);
  assert.deepEqual(await scoreState(212), { version: 3, tea: 0, count: 2, scores: [-4, 4] });
});

test('记分中途失败不占用请求编号，原笔重试可恢复', async () => {
  await room(213, [1, 2]);
  const score = { room_id: 213, to_user_id: 2, amount: 5, deduct_tea: true, request_id: randomUUID() };
  await db.prepare(`CREATE TRIGGER fail_score_retry BEFORE UPDATE OF version ON rooms
    WHEN OLD.id = 213 BEGIN SELECT RAISE(ABORT, 'test rollback'); END`).run();
  try {
    assert.notEqual((await request('score', score)).code, 0);
    assert.deepEqual(await scoreState(213), { version: 1, tea: 0, count: 0, scores: [0, 0] });
  } finally {
    await db.prepare('DROP TRIGGER fail_score_retry').run();
  }
  assert.equal((await request('score', score)).code, 0);
  assert.equal((await request('score', score)).code, 0);
  assert.deepEqual(await scoreState(213), { version: 2, tea: 1, count: 1, scores: [-5, 4] });
});

test('同编号两种金额同时到达时只接受先入账的一笔', async () => {
  await room(214, [1, 2]);
  const requestId = randomUUID();
  const amounts = [3, 5];
  const results = await Promise.all(amounts.map(amount => request('score', {
    room_id: 214, to_user_id: 2, amount, request_id: requestId
  })));
  assert.deepEqual(results.map(r => r.code).sort((a, b) => a - b), [0, 409]);
  const accepted = amounts[results.findIndex(r => r.code === 0)];
  assert.deepEqual(await scoreState(214), { version: 2, tea: 0, count: 1, scores: [-accepted, accepted] });
});

test('撤销中途失败全部回滚，同时重试只回滚一次', async () => {
  await room(21, [1, 2]);
  assert.equal((await request('score', { room_id: 21, amount: 8.55, to_user_id: 2, deduct_tea: true })).code, 0);
  const id = await db.prepare('SELECT id FROM transactions WHERE room_id = 21').first('id');
  // 出分方兼房主（1）不可撤销，仅收分方本人（2）可撤销
  assert.equal((await request('undo', { room_id: 21, transaction_id: id }, 1)).code, 403);
  const undo = () => request('undo', { room_id: 21, transaction_id: id }, 2);
  const state = () => db.prepare(`SELECT t.is_undone, r.accumulated_tea_money, r.version, a.score AS payer, b.score AS recipient
    FROM transactions t JOIN rooms r ON r.id = t.room_id
    JOIN room_users a ON a.room_id = r.id AND a.user_id = t.from_user_id
    JOIN room_users b ON b.room_id = r.id AND b.user_id = t.to_user_id WHERE t.id = ?`).bind(id).first();
  const before = await state();
  await db.prepare(`CREATE TRIGGER fail_test_undo BEFORE UPDATE OF is_undone ON transactions
    WHEN OLD.room_id = 21 BEGIN SELECT RAISE(ABORT, 'test rollback'); END`).run();
  assert.notEqual((await undo()).code, 0);
  assert.deepEqual(await state(), before);
  await db.prepare('DROP TRIGGER fail_test_undo').run();
  const outcomes = await Promise.all([undo(), undo()]);
  assert.equal(outcomes.filter(r => r.code === 0).length, 1);
  assert.deepEqual(await state(), { is_undone: 1, accumulated_tea_money: 0, version: 3, payer: 0, recipient: 0 });
});

test('撤销权限严格限制：普通记分仅收分方可撤、纯茶水仅缴纳人可撤、房主无特权且结算后禁止撤销', async () => {
  await room(22, [1, 2, 3]);
  // 2 给 3 记分：房主(1)和出分方(2)均不可撤，仅收分方(3)可撤
  assert.equal((await request('score', { room_id: 22, amount: 10, to_user_id: 3 }, 2)).code, 0);
  const transferTx = await db.prepare('SELECT id FROM transactions WHERE room_id = 22 AND to_user_id = 3').first('id');
  assert.equal((await request('undo', { room_id: 22, transaction_id: transferTx }, 1)).code, 403);
  assert.equal((await request('undo', { room_id: 22, transaction_id: transferTx }, 2)).code, 403);
  assert.equal((await request('undo', { room_id: 22, transaction_id: transferTx }, 3)).code, 0);

  // 2 纯缴茶水：房主(1)和旁人(3)均不可撤，仅缴纳人(2)可撤
  assert.equal((await request('score', { room_id: 22, amount: 1, to_user_id: 0 }, 2)).code, 0);
  const teaTx = await db.prepare('SELECT id FROM transactions WHERE room_id = 22 AND to_user_id = 0').first('id');
  assert.equal((await request('undo', { room_id: 22, transaction_id: teaTx }, 1)).code, 403);
  assert.equal((await request('undo', { room_id: 22, transaction_id: teaTx }, 3)).code, 403);
  assert.equal((await request('undo', { room_id: 22, transaction_id: teaTx }, 2)).code, 0);

  // 结算后即使收分方本人也不可撤销
  assert.equal((await request('score', { room_id: 22, amount: 5, to_user_id: 3 }, 2)).code, 0);
  const finalTx = await db.prepare('SELECT id FROM transactions WHERE room_id = 22 AND is_undone = 0').first('id');
  assert.equal((await request('settle', { room_id: 22 }, 1)).code, 0);
  assert.equal((await request('undo', { room_id: 22, transaction_id: finalTx }, 3)).code, 403);
});

test('清理精确匹配本房的虚拟牌友，同前缀房间仍可正常使用', async () => {
  await room(12, [1]);
  await room(123, [1]);
  for (const roomId of [12, 123]) {
    assert.equal((await request('guest/add', { room_id: roomId, nickname: '朋友' })).code, 0);
  }
  assert.equal((await request('delete', { room_id: 12 })).code, 0);
  assert.equal(await db.prepare('SELECT COUNT(*) AS n FROM rooms WHERE id = 12').first('n'), 0);
  assert.equal(await db.prepare('SELECT COUNT(*) AS n FROM users WHERE is_guest = 1 AND openid GLOB ?').bind('guest_r12_*').first('n'), 0);
  assert.equal(await db.prepare('SELECT COUNT(*) AS n FROM room_users WHERE room_id = 123').first('n'), 2);
});

test('有茶水流水的过期单人房可加入，无流水的单人房才会清理', async () => {
  await room(41, [1], true);
  const score = { room_id: 41, amount: 1, to_user_id: 0 };
  const outcomes = await Promise.all([request('score', score), request('score', score)]);
  assert.equal(outcomes.filter(r => r.code === 0).length, 1);
  assert.equal((await request('join', { room_code: '000041' }, 2)).code, 0);
  assert.equal(await db.prepare('SELECT COUNT(*) AS n FROM transactions WHERE room_id = 41 AND is_undone = 0').first('n'), 1);
  await room(42, [1], true);
  assert.equal((await request('join', { room_code: '000042' }, 2)).code, 404);
  assert.equal(await db.prepare('SELECT id FROM rooms WHERE id = 42').first(), null);
});

test('不活跃多人空房清理，有旧流水自动结算，刚记分的房间继续保留', async () => {
  for (const id of [61, 62, 63]) await room(id, [1, 2], true);
  for (const id of [62, 63]) {
    assert.equal((await request('score', { room_id: id, amount: 2.25, to_user_id: 2 })).code, 0);
  }
  await db.prepare("UPDATE transactions SET created_at = datetime('now', '-2 days') WHERE room_id = 62").run();
  const res = await mf.dispatchFetch('http://local.test/api/user/history', { headers: { authorization: 'Bearer ' + tokens[1] } });
  const { code, data } = await res.json();
  assert.equal(code, 0);
  assert.ok(!data.history.some(row => row.room_id === 61));
  const read = () => db.prepare('SELECT id, status FROM rooms WHERE id BETWEEN 61 AND 63 ORDER BY id').raw();
  assert.deepEqual(await read(), [[62, 1], [63, 0]]);
  assert.equal(await db.prepare('SELECT COUNT(*) AS n FROM transactions WHERE room_id IN (62, 63)').first('n'), 2);
});

async function billRequest(endpoint, roomId, params = {}, actor = 1) {
  const query = new URLSearchParams({ room_id: String(roomId), ...params });
  const response = await mf.dispatchFetch('http://local.test/api/room/' + endpoint + '?' + query, {
    headers: { authorization: 'Bearer ' + tokens[actor] }
  });
  return response.json();
}

async function seedBill(roomId, count) {
  await room(roomId, [1, 2, 3]);
  const entries = Array.from({ length: count }, (_, i) => ({
    id: roomId * 1000 + i + 1,
    // Time groups cross page boundaries, and insertion order differs from time order.
    created_at: '2025-09-14 12:00:0' + (i % 2),
    recipient: i % 2 ? 2 : 3,
    undone: i % 11 === 0 ? 1 : 0
  }));
  await db.batch(entries.map(t => db.prepare(
    'INSERT INTO transactions (id, room_id, from_user_id, to_user_id, amount, tea_deducted, is_undone, created_at) VALUES (?, ?, 1, ?, 2, 0.5, ?, ?)'
  ).bind(t.id, roomId, t.recipient, t.undone, t.created_at)));
  return entries;
}

test('每页30条：按创建时间和流水号倒序，翻页间新记分不挤掉旧记录', async () => {
  const id = 79;
  const entries = await seedBill(id, 65);
  const ordered = entries.sort((a, b) => b.created_at.localeCompare(a.created_at) || b.id - a.id);
  const ids = rows => rows.map(t => t.id);
  const first = (await billRequest('poll', id, { bill_paged: '1', local_version: '0' })).data;
  assert.deepEqual(ids(first.transactions), ids(ordered.slice(0, 30)));
  assert.equal(first.bill_page.has_more, true);
  const valid = ordered.filter(t => !t.undone);
  assert.equal(first.bill_stats.valid_count, valid.length);
  assert.equal(first.bill_stats.total_count, 65);
  const numbers = new Map(valid.slice().reverse().map((t, i) => [t.id, i + 1]));
  assert.deepEqual(first.transactions.map(t => t.round_no), first.transactions.map(t => numbers.get(t.id) ?? null));

  assert.equal((await request('score', { room_id: id, amount: 1, to_user_id: 2 })).code, 0);
  const second = (await billRequest('transactions', id, { cursor: first.bill_page.next_cursor })).data;
  const last = (await billRequest('transactions', id, { cursor: second.bill_page.next_cursor })).data;
  assert.deepEqual(ids(second.transactions), ids(ordered.slice(30, 60)));
  assert.deepEqual(ids(last.transactions), ids(ordered.slice(60)));
  assert.equal(last.bill_page.has_more, false);
  assert.equal(last.bill_page.next_cursor, null);
  const latest = (await billRequest('poll', id, { bill_paged: '1', local_version: '0' })).data;
  assert.equal(latest.bill_stats.total_count, 66);
  assert.ok(latest.transactions[0].id > Math.max(...ids(ordered)));

  const playerRows = ordered.filter(t => t.recipient === 3);
  const byPlayer = (await billRequest('transactions', id, { user_id: '3' })).data;
  assert.deepEqual(ids(byPlayer.transactions), ids(playerRows.slice(0, 30)));
  const older = (await billRequest('transactions', id, { user_id: '3', cursor: byPlayer.bill_page.next_cursor })).data;
  assert.deepEqual(ids(older.transactions), ids(playerRows.slice(30)));
  const stats = latest.bill_stats.player_totals.find(p => p.user_id === 3);
  const expectedCount = playerRows.filter(t => !t.undone).length;
  assert.deepEqual([stats.count, stats.income, stats.expense], [expectedCount, expectedCount * 1.5, 0]);
});

async function billSocket(roomId, paged) {
  const query = new URLSearchParams({ room_id: String(roomId), token: tokens[1] });
  if (paged) query.set('bill_paged', '1');
  const res = await mf.dispatchFetch('http://local.test/api/room/ws?' + query, { headers: { upgrade: 'websocket' } });
  assert.equal(res.status, 101);
  res.webSocket.accept();
  return res.webSocket;
}

function nextBillUpdate(ws) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timed out waiting for room update')), 5000);
    const onMessage = ({ data }) => {
      const message = JSON.parse(data);
      if (message.type !== 'update') return;
      clearTimeout(timer);
      ws.removeEventListener('message', onMessage);
      resolve(message);
    };
    ws.addEventListener('message', onMessage);
  });
}

test('同一房间的新客户端收到30条，旧客户端仍可同步完整账单', async (t) => {
  const id = 80;
  await seedBill(id, 30);
  const exact = (await billRequest('poll', id, { bill_paged: '1' })).data;
  assert.equal(exact.transactions.length, 30);
  assert.equal(exact.bill_page.has_more, false);
  const modern = await billSocket(id, true);
  t.after(() => modern.close(1000));
  const legacy = await billSocket(id, false);
  t.after(() => legacy.close(1000));
  const updates = Promise.all([nextBillUpdate(modern), nextBillUpdate(legacy)]);
  const [result, [paged, full]] = await Promise.all([
    request('score', { room_id: id, amount: 3, to_user_id: 2 }), updates
  ]);
  assert.equal(result.code, 0);
  assert.equal(paged.transactions.length, 30);
  assert.equal(paged.bill_page.has_more, true);
  assert.equal(paged.bill_stats.valid_count, 28);
  assert.equal(full.transactions.length, 31);
  assert.equal(paged.transactions[0].id, full.transactions[0].id);
  const oldPoll = (await billRequest('poll', id)).data;
  assert.equal(oldPoll.transactions.length, 31);
});

test('好友备注支持设置、修改、清空且按本人隔离，随 /me、/history 和 /remarks 返回', async () => {
  await room(81, [1, 2]);
  const guest = await request('guest/add', { room_id: 81, nickname: '临时牌友' });
  assert.equal(guest.code, 0);

  const userPost = async (path, body, actor = 1) => (await mf.dispatchFetch(`http://local.test/api/user/${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${tokens[actor]}` },
    body: JSON.stringify(body)
  })).json();
  const userGet = async (path, actor = 1) => (await mf.dispatchFetch(`http://local.test/api/user/${path}`, {
    headers: { authorization: `Bearer ${tokens[actor]}` }
  })).json();

  // 拒绝给自己、虚拟牌友或超长字符串设置备注
  assert.equal((await userPost('remark', { target_user_id: 1, remark: '自己' }, 1)).code, 400);
  assert.equal((await userPost('remark', { target_user_id: guest.data.user_id, remark: '虚拟' }, 1)).code, 404);
  assert.equal((await userPost('remark', { target_user_id: 2, remark: '字'.repeat(33) }, 1)).code, 400);

  // 用户 1 给用户 2 设备注；用户 2 看不到用户 1 的备注
  assert.deepEqual((await userPost('remark', { target_user_id: 2, remark: ' 阿强(公司) ' }, 1)).data, {
    target_user_id: 2,
    remark: '阿强(公司)'
  });
  assert.equal((await userGet('me', 1)).data.remarks['2'], '阿强(公司)');
  assert.equal((await userGet('history', 1)).data.remarks['2'], '阿强(公司)');
  assert.equal((await userGet('remarks', 1)).data.remarks['2'], '阿强(公司)');
  assert.deepEqual((await userGet('remarks', 2)).data.remarks, {});

  // 修改备注后覆盖生效；传空字符串则清除备注
  assert.equal((await userPost('remark', { target_user_id: 2, remark: '强哥' }, 1)).data.remark, '强哥');
  assert.equal((await userGet('remarks', 1)).data.remarks['2'], '强哥');
  assert.equal((await userPost('remark', { target_user_id: 2, remark: '   ' }, 1)).data.remark, '');
  assert.deepEqual((await userGet('remarks', 1)).data.remarks, {});
});

test('新房累计值与有效流水一致，重发、代理、茶水和最后一笔撤销不会重复统计', async () => {
  const { data: created } = await request('create', { force_new: true }, 3);
  const room_id = created.id;
  await request('join', { room_code: created.room_code }, 2);
  const guest = (await request('guest/add', { room_id, nickname: '代记' }, 3)).data.user_id;
  const poll = async () => (await billRequest('poll', room_id, { bill_paged: 1 }, 3)).data;
  assert.deepEqual((await poll()).bill_stats, { total_count: 0, valid_count: 0, last_valid_at: null, player_totals: [] });
  await request('set-tea', { room_id, tea_mode: 1, tea_money_per_tx: 5, total_tea_money: 10 }, 3);
  const payload = { room_id, from_user_id: guest, to_user_id: 2, amount: 82.1, deduct_tea: true, request_id: randomUUID() };
  await Promise.all([request('score', payload, 3), request('score', payload, 3)]);
  await request('score', { room_id, to_user_id: 0, amount: 1.23 }, 2);
  const snapshot = await poll();
  assert.equal(snapshot.bill_stats.total_count, 2);
  assert.equal(snapshot.bill_stats.valid_count, 2);
  assert.deepEqual(snapshot.bill_stats.player_totals.find(p => p.user_id === 2),
    { user_id: 2, count: 2, income: 77.99, expense: 1.23, net: 76.76 });
  assert.equal(snapshot.bill_stats.player_totals.find(p => p.user_id === guest).net, -82.1);
  assert.equal(snapshot.players.find(p => p.user_id === 3).has_tx, 0);
  for (const tx of snapshot.transactions) {
    const undo = () => request('undo', { room_id, transaction_id: tx.id }, 2);
    assert.equal((await Promise.all([undo(), undo()])).filter(r => !r.code).length, 1);
  }
  const final = await poll();
  assert.deepEqual(final.bill_stats, { total_count: 2, valid_count: 0, last_valid_at: null, player_totals: [] });
  assert.ok(final.players.every(p => !p.has_tx && !p.score));
});

test('走势仅限已结算房间成员，过滤撤销，按时间与 ID 跨大页返回精确分值', async () => {
  await room(401, [1, 2]);
  assert.equal((await billRequest('trend', 401)).code, 409);
  await db.batch([
    db.prepare(`WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<1003)
      INSERT INTO transactions(room_id, from_user_id, to_user_id, amount, tea_deducted, is_undone, created_at)
      SELECT 401, 1, 2, i, 0.15, i = 500, '2026-01-01 00:00:00' FROM seq`),
    db.prepare('UPDATE rooms SET status=1, version=4 WHERE id=401')
  ]);
  assert.equal((await billRequest('trend', 401, {}, 3)).code, 403);
  assert.equal((await billRequest('trend', 401, { cursor: 'bad' })).code, 400);
  const first = (await billRequest('trend', 401)).data;
  assert.equal(first.version, 4);
  assert.equal(first.steps.length, 1000);
  const more = (await billRequest('trend', 401, { cursor: first.next_cursor })).data;
  assert.equal(more.next_cursor, null);
  assert.deepEqual([...first.steps, ...more.steps], Array.from({ length: 1003 }, (_, i) => 1003 - i)
    .filter(i => i !== 500).map(i => [1, 2, i * 100, i * 100 - 15]));
});

test('战绩翻页可以只取记录，首页只清理当前用户的超时房，定时任务跨批次清理其余房间', async () => {
  for (let i = 500; i < 510; i++) await room(i, [1], true);
  await room(511, [1, 2], true);
  await room(512, [1, 3], true);
  const history = async query => (await (await mf.dispatchFetch('http://local.test/api/user/history?' + query, {
    headers: { authorization: 'Bearer ' + tokens[3] }
  })).json()).data;
  const brief = await history('page=2&limit=1&history_only=1');
  assert.equal(brief.history.length, 1);
  assert.equal(brief.summary, undefined);
  assert.ok((await history('page=2&limit=1')).summary);
  const read = () => db.prepare('SELECT id FROM rooms WHERE id BETWEEN 500 AND 512 ORDER BY id').raw();
  assert.equal((await read()).length, 12);
  const firstPage = await history('page=1');
  assert.ok(!firstPage.history.some(r => r.room_id === 512));
  assert.deepEqual(await read(), [...Array.from({length:10}, (_, i) => [500 + i]), [511]]);
  const worker = await mf.getWorker();
  await worker.scheduled({ cron: '*/30 * * * *' });
  assert.deepEqual(await read(), []);
});

test('存量库自动补列与索引，历史流水不需要回填即可显示正确统计', async () => {
  const legacy = new Miniflare(workerOptions);
  try {
    const d = await legacy.getD1Database('DB');
    const schema = readFileSync(resolve(server, 'schema.sql'), 'utf8')
      .replace(/^ +(?:valid_bill_count|bill_count|income_cents|expense_cents) INTEGER,.*$/gm, '')
      .replace(/^CREATE INDEX IF NOT EXISTS (?:idx_tx_valid_|idx_rooms_active_id|idx_rooms_created|idx_real_users_created).*$/gm, '');
    await d.batch(schema.split(';').filter(s => s.trim()).map(s => d.prepare(s)));
    await d.batch([
      d.prepare("INSERT INTO users(id,openid,nickname) VALUES(1,'player1','甲'),(2,'player2','乙')"),
      d.prepare("INSERT INTO rooms(id,room_code,owner_id) VALUES(1,'OLD001',1)"),
      d.prepare('INSERT INTO room_users(room_id,user_id,score) VALUES(1,1,-2),(1,2,2)'),
      d.prepare('INSERT INTO transactions(room_id,from_user_id,to_user_id,amount) VALUES(1,1,2,2)')
    ]);
    const { data } = await loginAt(legacy, 'http://local.test', 'fixture-code');
    const res = await legacy.dispatchFetch('http://local.test/api/room/poll?room_id=1&bill_paged=1', {
      headers: { authorization: 'Bearer ' + data.token }
    });
    const snapshot = (await res.json()).data;
    assert.equal(snapshot.bill_stats.valid_count, 1);
    assert.equal(snapshot.bill_stats.player_totals.find(p => p.user_id === 2).net, 2);
    assert.equal(await d.prepare('SELECT bill_count FROM rooms WHERE id=1').first('bill_count'), null);
    assert.ok(await d.prepare("SELECT name FROM sqlite_master WHERE name='idx_tx_valid_room_time'").first());
  } finally {
    await legacy.dispose();
  }
});

test('长局首屏和个人过期检查的读取量不随历史流水或无关房间线性增长', async () => {
  const { outputFiles } = buildSync({
    entryPoints: [resolve(server, 'src/services/room.ts')], bundle: true, format: 'cjs', write: false
  });
  const services = { exports: {} };
  new Function('module', outputFiles[0].text)(services);
  const local = new Miniflare(workerOptions);
  try {
    const d = await local.getD1Database('DB');
    await initializeDatabase(d);
    await d.batch([
      d.prepare("INSERT INTO users(id,openid,nickname) VALUES (1,'a','甲'),(2,'b','乙'),(3,'c','丙'),(4,'d','丁')"),
      d.prepare("INSERT INTO rooms(id,room_code,owner_id,bill_count,valid_bill_count) VALUES(1,'ACTIVE',1,6000,6000)"),
      d.prepare(`INSERT INTO room_users(room_id,user_id,score,bill_count,income_cents,expense_cents)
        VALUES(1,1,-6000,6000,0,600000),(1,2,6000,6000,600000,0),(1,3,0,0,0,0),(1,4,0,0,0,0)`),
      d.prepare(`WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<6000)
        INSERT INTO transactions(room_id,from_user_id,to_user_id,amount) SELECT 1,1,2,1 FROM seq`),
      d.prepare(`WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<1000)
        INSERT INTO rooms(room_code,owner_id) SELECT 'R'||i,2 FROM seq`)
    ]);
    let reads = 0;
    const measured = {
      prepare: d.prepare.bind(d),
      async batch(statements) {
        const replies = await d.batch(statements);
        for (const reply of replies) reads += reply.meta.rows_read;
        return replies;
      }
    };
    const state = await services.exports.fetchRoomState(measured, 1, true, 1);
    assert.equal(state.transactions.length, 30);
    assert.equal(state.bill_stats.valid_count, 6000);
    assert.ok(reads > 0 && reads < 300, 'snapshot rows_read=' + reads);

    reads = 0;
    measured.prepare = sql => {
      const statement = d.prepare(sql);
      if (!sql.includes(' AS has_tx')) return statement;
      return { bind: (...args) => ({
        async all() {
          const result = await statement.bind(...args).all();
          reads += result.meta.rows_read;
          return result;
        }
      }) };
    };
    await services.exports.maintainRooms({ DB: measured, ROOM_DO: {} }, 1);
    assert.ok(reads > 0 && reads < 100, 'cleanup rows_read=' + reads);
  } finally {
    await local.dispose();
  }
});
