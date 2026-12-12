const { before, after, test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { createRequire } = require('node:module');
const { resolve } = require('node:path');

const server = resolve(__dirname, '../packages/server');
const serverRequire = createRequire(resolve(server, 'package.json'));
const { Miniflare } = serverRequire('miniflare');
const { buildSync } = serverRequire('esbuild');
let mf, db, adminToken;

before(async () => {
  const build = buildSync({ entryPoints: [resolve(server, 'src/index.ts')], bundle: true, format: 'esm', write: false });
  mf = new Miniflare({
    modules: true, script: build.outputFiles[0].text, compatibilityDate: '2023-05-18', d1Databases: ['DB'],
    bindings: { ADMIN_USERNAME: 'fixture', ADMIN_PASSWORD: 'fixture', ADMIN_TOKEN_SECRET: 'fixture-secret' }
  });
  db = await mf.getD1Database('DB');
  // 模拟已有孤立积分和流水的旧库，仅在该测试库省略 room_id 外键。
  const schema = readFileSync(resolve(server, 'schema.sql'), 'utf8')
    .replaceAll('FOREIGN KEY (room_id) REFERENCES rooms(id),', '');
  await db.batch(schema.split(';').filter(s => s.trim()).map(s => db.prepare(s)));
  const res = await mf.dispatchFetch('http://local.test/api/admin/login', {
    method: 'POST', body: JSON.stringify({ username: 'fixture', password: 'fixture' })
  });
  adminToken = (await res.json()).data.token;
  await db.batch([
    db.prepare(`INSERT INTO users(id, openid, nickname) VALUES
      (1,'u1','房主'), (2,'u2','成员'), (3,'u3','付分人'), (4,'u4','收分人'), (5,'u5','代记人'), (6,'u6','待清空')`),
    db.prepare("INSERT INTO users(id,openid,nickname,is_guest) VALUES(7,'u7','虚拟牌友',1)"),
    db.prepare("INSERT INTO rooms(id, room_code, owner_id) VALUES (20,'ABC123',1)"),
    db.prepare('INSERT INTO room_users(room_id,user_id,score) VALUES (20,2,0), (90,1,2), (90,6,-5)'),
    db.prepare(`INSERT INTO transactions(room_id,from_user_id,to_user_id,request_actor_id,amount,is_undone) VALUES
      (20,3,4,5,8,1), (90,1,2,1,2,0), (90,6,2,6,2,0), (90,2,6,2,3,1), (90,1,2,6,6,0)`),
    db.prepare("INSERT INTO user_sessions(token_hash,user_id,expires_at) VALUES('session-fixture',6,9999999999)")
  ]);
});
after(async () => { if (mf) await mf.dispose(); });

async function clear(userId, token = adminToken) {
  const res = await mf.dispatchFetch('http://local.test/api/admin/user/game-history?userId=' + userId, {
    method: 'DELETE', headers: { authorization: 'Bearer ' + token }
  });
  return res.json();
}

test('进行中和已结算房间均阻止清空，包括仅为房主或仅有流水关联的用户', async () => {
  for (const status of [0, 1]) {
    await db.prepare('UPDATE rooms SET status = ? WHERE id = 20').bind(status).run();
    for (const id of [1, 2, 3, 4, 5]) {
      const result = await clear(id);
      assert.equal(result.code, 409);
      assert.match(result.message, /ABC123/);
    }
  }
  assert.equal((await db.prepare('SELECT score FROM room_users WHERE room_id = 90 AND user_id = 1').first()).score, 2);
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM transactions').first()).n, 5);
});

test('清空须为管理员操作且只能针对有效的真实账号', async () => {
  assert.equal((await clear(6, 'invalid')).code, 401);
  for (const id of ['0', '6abc', '6.1']) assert.equal((await clear(id)).code, 400);
  for (const id of [7, 99]) assert.equal((await clear(id)).code, 404);
});

test('清空遗留积分和流水会一起提交，重复清空安全，保留账号与其他用户的记录', async () => {
  await db.prepare(`CREATE TRIGGER fail_clear BEFORE DELETE ON room_users WHEN OLD.user_id = 6
    BEGIN SELECT RAISE(ABORT, 'test rollback'); END`).run();
  try {
    assert.equal((await clear(6)).code, 500);
    assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM transactions').first()).n, 5);
  } finally {
    await db.prepare('DROP TRIGGER fail_clear').run();
  }
  assert.deepEqual((await clear(6)).data, { cleared_records: 4 });
  assert.deepEqual((await clear(6)).data, { cleared_records: 0 });
  assert.equal((await db.prepare('SELECT nickname FROM users WHERE id = 6').first()).nickname, '待清空');
  assert.ok(await db.prepare('SELECT 1 FROM user_sessions WHERE user_id = 6').first());
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM room_users WHERE user_id = 6').first()).n, 0);
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM transactions').first()).n, 2);
  assert.equal((await db.prepare('SELECT score FROM room_users WHERE room_id = 90 AND user_id = 1').first()).score, 2);
});

test('后台房间列表与详情同分时按用户 ID 排名，与进房顺序无关', async () => {
  await db.batch([
    db.prepare("INSERT INTO rooms(id, room_code, owner_id, status) VALUES (21, 'TIE123', 1, 1)"),
    db.prepare(`INSERT INTO room_users(room_id, user_id, score, joined_at) VALUES
      (21, 4, 10, '2026-01-01'), (21, 3, 10, '2026-01-02'),
      (21, 2, -10, '2026-01-03'), (21, 1, -10, '2026-01-04')`),
    db.prepare('INSERT INTO transactions(room_id, from_user_id, to_user_id, amount) VALUES (21, 1, 3, 10), (21, 2, 4, 10)')
  ]);
  const headers = { authorization: 'Bearer ' + adminToken };
  const list = await mf.dispatchFetch('http://local.test/api/admin/rooms?room_code=TIE123', { headers });
  const [row] = (await list.json()).data.list;
  assert.equal(row.max_winner_name, '付分人');
  assert.equal(row.max_loser_name, '房主');
  const detail = await mf.dispatchFetch('http://local.test/api/admin/room/detail?room_id=21', { headers });
  assert.deepEqual((await detail.json()).data.players.map(p => p.user_id), [3, 4, 1, 2]);
});
