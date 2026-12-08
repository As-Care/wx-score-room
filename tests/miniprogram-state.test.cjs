const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { createRequire } = require('node:module');
const { resolve } = require('node:path');
const { runInNewContext } = require('node:vm');

// Load the real page and app definitions, with only the WeChat runtime mocked.
function load(relativePath, globals) {
  const file = resolve(__dirname, '../packages/miniprogram', relativePath);
  const source = readFileSync(file, 'utf8').replace(/^import \* as echarts .*$/m, '');
  runInNewContext(source, { require: createRequire(file), ...globals }, { filename: file });
}

function createClient(pageName, wx = {}) {
  let app;
  let page;
  const runtime = {
    setStorageSync() {}, removeStorageSync() {}, showToast() {}, showLoading() {},
    hideLoading() {}, stopPullDownRefresh() {}, getAccountInfoSync: () => ({}),
    ...wx
  };
  load('app.js', { App(value) { app = value; }, wx: runtime });
  load(`pages/${pageName}/index.js`, {
    getApp: () => app, wx: runtime, Page(value) { page = value; },
    setInterval, clearInterval, setTimeout, clearTimeout
  });
  page.setData = (changes, callback) => {
    Object.assign(page.data, changes);
    callback?.();
  };
  return { app, page };
}

const user = { id: 1, nickname: '玩家' };
function respond(request, data) {
  request.success({ statusCode: 200, data: { code: 0, data } });
}

test('首次登录会查进行中房间，首屏和同时刷新共用查询，房间结束后清除入口', async () => {
  const room = { id: 8, room_code: 'ABC123', is_owner: false, player_count: 3 };
  const requests = [];
  let me;
  const { page } = createClient('index', {
    login: options => options.success({ code: 'wx-code' }),
    request(req) {
      if (req.url.endsWith('/config')) return respond(req, {});
      requests.push(req.url.split('/').pop());
      if (req.url.endsWith('/login')) return respond(req, { token: 'fresh', user });
      assert.equal(req.header.Authorization, 'Bearer fresh');
      me = req;
    }
  });
  page.onLoad({});
  page.onShow();
  await new Promise(setImmediate);
  assert.deepEqual(requests, ['login', 'me']);

  const refresh = page.onPullDownRefresh();
  assert.deepEqual(requests, ['login', 'me']);
  respond(me, { ...user, active_room: room });
  await refresh;
  assert.deepEqual(page.data.activeRoom, room);

  const next = page.onPullDownRefresh();
  assert.deepEqual(requests, ['login', 'me', 'me']);
  respond(me, { ...user, active_room: null });
  await next;
  assert.equal(page.data.activeRoom, null);
});

test('离线启动保留凭证，恢复后两次点击建房只提交一次', async () => {
  let online = false;
  let checks = 0;
  let created = 0;
  let navigations = 0;
  const { app, page } = createClient('index', {
    request(req) {
      if (req.url.endsWith('/user/me')) {
        checks++;
        if (!online) return req.fail({ errMsg: 'offline' });
        return respond(req, user);
      }
      assert.ok(req.url.endsWith('/room/create'));
      created++;
      respond(req, { id: 5, room_code: 'ROOM01' });
    },
    navigateTo() { navigations++; }
  });
  app.globalData.token = 'cached';
  assert.equal(await page.initUserSession(), false);
  assert.equal(app.globalData.token, 'cached');
  online = true;
  page.onCreateRoom();
  page.onCreateRoom();
  await new Promise(setImmediate);
  assert.equal(checks, 2);
  assert.equal(created, 1);
  assert.equal(navigations, 1);
});

test('业务码 401 触发重新登录，无凭证时下拉刷新也可重试失败的登录', async () => {
  let online = false;
  let logins = 0;
  const { app, page } = createClient('index', {
    request(req) {
      if (req.url.endsWith('/user/me')) {
        if (req.header.Authorization === 'Bearer expired') return req.success({ statusCode: 200, data: { code: 401 } });
        return respond(req, { ...user, active_room: null });
      }
      if (req.url.endsWith('/config')) return respond(req, {});
      assert.ok(req.url.endsWith('/user/login'));
      respond(req, { token: 'fresh', user });
    },
    login(options) {
      logins++;
      if (online) options.success({ code: 'code' });
      else options.fail({ errMsg: 'offline' });
    }
  });
  app.globalData.token = 'expired';
  assert.equal(await page.initUserSession(), false);
  assert.equal(app.globalData.token, '');
  online = true;
  await page.onPullDownRefresh();
  assert.equal(logins, 2);
  assert.equal(app.globalData.token, 'fresh');
  assert.equal(page.data.nickname, user.nickname);
});

function snapshot(version, score, status = 0) {
  return {
    room: { id: 5, version, status, total_tea_money: 10, tea_money_per_tx: 1 },
    players: [{ user_id: 1, nickname: '玩家', score }],
    transactions: []
  };
}

function scoreClient() {
  const requests = [];
  const storage = new Map();
  const players = [{ user_id: 1, nickname: '甲', score: 0 }, { user_id: 2, nickname: '乙', score: 0 }];
  function enter(roomId = 5, actor = 1) {
    const { app, page } = createClient('room', {
      getStorageSync: key => structuredClone(storage.get(key)),
      setStorageSync: (key, value) => storage.set(key, structuredClone(value)),
      removeStorageSync: key => storage.delete(key),
      request(req) {
        assert.ok(req.url.endsWith('/room/score'));
        requests.push(req);
      }
    });
    app.globalData.userInfo = { id: actor };
    page.onLoad({ room_id: String(roomId) });
    page.setData({ players, roomInfo: { id: roomId, status: 0, total_tea_money: 1, accumulated_tea_money: 0, tea_money_per_tx: 1 } });
    page.pollRoomData = () => {};
    page.startDurationTimer = () => {};
    page.connectWebSocket = () => {};
    page.onShow();
    return page;
  }
  function openScore(page, player) {
    page.onPlayerTap({ currentTarget: { dataset: { user: player } } });
    page.onScoreValueChange({ detail: '5' });
  }
  return { enter, openScore, players, requests };
}

test('记分回包丢失后重试沿用原编号，确认成功后相同分值可再记一笔', async () => {
  const { enter, openScore, players, requests } = scoreClient();
  const page = enter();
  openScore(page, players[1]);
  page.submitScore();
  page.submitScore();
  assert.equal(requests.length, 1);
  const payload = { ...requests[0].data };
  assert.ok(typeof payload.request_id === 'string' && payload.request_id.length > 0);
  requests[0].fail({ errMsg: 'request:fail timeout' });
  await new Promise(setImmediate);

  assert.ok(page.data.pendingScoreText);
  page.onPlayerTap({ currentTarget: { dataset: { user: players[0] } } });
  assert.equal(page.data.showScoreModal, false);
  assert.equal(requests.length, 1);
  page.retryPendingScore();
  page.retryPendingScore();
  assert.equal(requests.length, 2);
  assert.deepEqual({ ...requests[1].data }, payload);
  respond(requests[1], { status: 'ok' });
  await new Promise(setImmediate);
  assert.equal(page.data.showScoreModal, false);
  assert.equal(page.data.pendingScoreText, '');

  openScore(page, players[1]);
  page.submitScore();
  assert.equal(requests.length, 3);
  assert.notEqual(requests[2].data.request_id, payload.request_id);
  assert.equal(requests[2].data.amount, payload.amount);
  respond(requests[2], { status: 'ok' });
  await new Promise(setImmediate);
});

test('离开房间后可确认原笔茶水，即使茶水已收满，其他房间和账号不会重试该笔', async () => {
  const { enter, openScore, players, requests } = scoreClient();
  const original = enter();
  openScore(original, players[0]);
  original.submitScore();
  assert.equal(requests[0].data.to_user_id, 0);
  const payload = { ...requests[0].data };
  requests[0].fail({ errMsg: 'request:fail timeout' });
  await new Promise(setImmediate);
  original.onCloseScorePopup();
  original.onUnload();
  for (const page of [enter(6), enter(5, 2)]) {
    assert.equal(page.data.pendingScoreText, '');
    page.retryPendingScore();
    assert.equal(requests.length, 1);
  }

  const resumed = enter();
  assert.ok(resumed.data.pendingScoreText);
  resumed.setData({ roomInfo: { ...resumed.data.roomInfo, accumulated_tea_money: 1 } });
  resumed.retryPendingScore();
  assert.equal(requests.length, 2);
  assert.deepEqual({ ...requests[1].data }, payload);
  respond(requests[1], { status: 'ok' });
  await new Promise(setImmediate);
  enter().retryPendingScore();
  assert.equal(requests.length, 2);
});

test('服务器暂时故障时保留原笔，明确拒绝后可重新记分', async () => {
  const { enter, openScore, players, requests } = scoreClient();
  const page = enter();
  openScore(page, players[1]);
  page.submitScore();
  const payload = { ...requests[0].data };
  requests[0].success({ statusCode: 502, data: '' });
  await new Promise(setImmediate);
  page.retryPendingScore();
  assert.deepEqual({ ...requests[1].data }, payload);
  requests[1].success({ statusCode: 200, data: { code: 409, message: '房间状态已变更' } });
  await new Promise(setImmediate);
  page.retryPendingScore();
  assert.equal(requests.length, 2);
  openScore(page, players[1]);
  page.submitScore();
  assert.notEqual(requests[2].data.request_id, payload.request_id);
  respond(requests[2], { status: 'ok' });
  await new Promise(setImmediate);
});

test('旧页面的成功回包晚到，不会清掉新一笔待确认的记分', async () => {
  const { enter, openScore, players, requests } = scoreClient();
  const firstPage = enter();
  openScore(firstPage, players[1]);
  firstPage.submitScore();
  firstPage.onUnload();

  const nextPage = enter();
  nextPage.retryPendingScore();
  assert.equal(requests[1].data.request_id, requests[0].data.request_id);
  respond(requests[1], { status: 'ok' });
  await new Promise(setImmediate);
  openScore(nextPage, players[1]);
  nextPage.submitScore();
  const secondId = requests[2].data.request_id;
  assert.notEqual(secondId, requests[0].data.request_id);
  requests[2].fail({ errMsg: 'request:fail timeout' });
  respond(requests[0], { status: 'ok' });
  await new Promise(setImmediate);

  nextPage.retryPendingScore();
  assert.equal(requests.length, 4);
  assert.equal(requests[3].data.request_id, secondId);
  respond(requests[3], { status: 'ok' });
  await new Promise(setImmediate);
});

test('乱序快照不能回滚积分，正在编辑的茶水草稿独立于推送', () => {
  const { page } = createClient('room');
  page.applyRoomData(snapshot(4, 8));
  page.showTeaPopup();
  page.onTotalTeaChange({ detail: '25' });
  page.applyRoomData(snapshot(6, 11));
  page.applyRoomData(snapshot(5, 10));
  assert.equal(page.data.localVersion, 6);
  assert.equal(page.data.players[0].score, 11);
  assert.equal(page.data.inputTotalTea, '25');
  page.onCloseTeaPopup();
  page.showTeaPopup();
  assert.equal(page.data.inputTotalTea, 10);
});

test('WebSocket 打开时按本地版本补回已错过的最终结算', async () => {
  let onOpen;
  const socket = {
    onOpen(fn) { onOpen = fn; }, close() {},
    onMessage() {}, onError() {}, onClose() {}
  };
  const { page } = createClient('room', {
    connectSocket: () => socket,
    request(req) {
      const url = new URL(req.url);
      assert.equal(url.pathname, '/api/room/poll');
      assert.equal(url.searchParams.get('room_id'), '5');
      assert.equal(url.searchParams.get('local_version'), '4');
      assert.equal(url.searchParams.get('bill_paged'), '1');
      respond(req, { ...snapshot(7, 14, 1), has_update: true, has_viewed_settle: 0 });
    }
  });
  page.isPageVisible = true;
  page.data.roomId = 5;
  page.applyRoomData(snapshot(4, 8));
  page.connectWebSocket();
  onOpen();
  await new Promise(setImmediate);
  assert.equal(page.data.roomStatus, 1);
  assert.equal(page.data.localVersion, 7);
  assert.equal(page.data.sortedPlayers[0].score, 14);
  assert.equal(page.socketTask, null);
});

test('小程序与后台都保留同名收分人，同时隐藏系统茶水金库的路径', async () => {
  const mini = require('../packages/miniprogram/utils/settle');
  const admin = await import('../packages/admin/src/utils/settle.js');
  for (const { calculateSettleSchemes } of [mini, admin]) {
    const players = [
      { user_id: 1, nickname: '甲', score: -10 },
      { user_id: 2, nickname: '茶水金库', score: 8 }
    ];
    assert.deepEqual(calculateSettleSchemes(players, 2, null), [{ from: '甲', to: '茶水金库', amount: 8 }]);
    assert.deepEqual(calculateSettleSchemes(players, 2, 2), [{ from: '甲', to: '茶水金库', amount: 10 }]);
  }
});
