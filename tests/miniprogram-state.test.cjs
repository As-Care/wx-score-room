const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync, readdirSync, existsSync } = require('node:fs');
const { createRequire } = require('node:module');
const { resolve, dirname } = require('node:path');
const { runInNewContext } = require('node:vm');

// Load the real page and app definitions, with only the WeChat runtime mocked.
function load(relativePath, globals) {
  const file = resolve(__dirname, '../packages/miniprogram', relativePath);
  const source = readFileSync(file, 'utf8');
  runInNewContext(source, { require: createRequire(file), ...globals }, { filename: file });
}

function createClient(pageName, wx = {}, getCurrentPages = () => []) {
  let app;
  let page;
  const runtime = {
    setStorageSync() {}, removeStorageSync() {}, showToast() {}, showLoading() {},
    hideLoading() {}, stopPullDownRefresh() {}, getAccountInfoSync: () => ({}),
    ...wx
  };
  load('app.js', { App(value) { app = value; }, wx: runtime, getCurrentPages });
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

test('首页无网络时跳过在线初始化，单机入口可直接打开，返回联网首页后照常查房', async () => {
  let networkType = 'none';
  const calls = [];
  const routes = [];
  const { app, page } = createClient('index', {
    getNetworkType: options => options.success({ networkType }),
    navigateTo: options => routes.push(options.url),
    request(req) {
      const path = new URL(req.url).pathname;
      calls.push(path);
      return respond(req, path === '/api/user/me' ? { ...user, active_room: { id: 9 } } : {});
    }
  });
  app.globalData.token = 'cached';
  page.onLoad({});
  page.onShow();
  page.goToOfflineLedger();
  page.goToOfflineLedger();
  assert.deepEqual(calls, []);
  assert.deepEqual(routes, ['/pages/offline/index']);
  page.onHide();
  page.onShow();
  page.goToOfflineHistory();
  assert.deepEqual(routes, ['/pages/offline/index', '/pages/offline-history/index']);
  page.onHide();
  networkType = 'wifi';
  page.onShow();
  await new Promise(setImmediate);
  assert.deepEqual(calls.sort(), ['/api/config', '/api/user/me']);
  assert.equal(page.data.activeRoom.id, 9);
});

test('经过弱网首页进入本地记分本，后台登录不遮挡，迟到的封禁响应只清理在线凭证', async () => {
  let route = 'pages/index/index';
  let loginRequest;
  const events = [];
  const { app, page } = createClient('index', {
    getNetworkType: options => options.success({ networkType: 'wifi' }),
    login: options => options.success({ code: 'wx-code' }),
    showLoading: () => events.push('loading'),
    showModal: () => events.push('modal'),
    reLaunch: () => events.push('redirect'),
    request(req) {
      if (req.url.endsWith('/config')) return respond(req, {});
      loginRequest = req;
    },
    navigateTo: options => { route = options.url.slice(1); }
  }, () => [{ route }]);
  page.onLoad({});
  page.onShow();
  assert.ok(loginRequest.url.endsWith('/api/user/login'));
  page.goToOfflineLedger();
  page.onHide();
  loginRequest.success({ statusCode: 403, data: {} });
  await new Promise(setImmediate);
  assert.equal(route, 'pages/offline/index');
  assert.equal(app.globalData.token, '');
  assert.deepEqual(events, []);
});

test('选择单机后，首页尚未完成的登录流程不再发起后续请求', async () => {
  for (const leaveAfterLoginRequest of [false, true]) {
    const paths = [];
    let wxLogin;
    let workerLogin;
    const { page } = createClient('index', {
      login: options => { wxLogin = options; },
      request(req) {
        const path = new URL(req.url).pathname;
        paths.push(path);
        if (path === '/api/user/login') workerLogin = req;
        else respond(req, {});
      },
      navigateTo() {}
    });
    page.onLoad({});
    page.onShow();
    if (leaveAfterLoginRequest) wxLogin.success({ code: 'wx-code' });
    page.goToOfflineLedger();
    page.onHide();
    const before = [...paths];
    if (leaveAfterLoginRequest) respond(workerLogin, { token: 'fresh', user });
    else wxLogin.success({ code: 'wx-code' });
    await new Promise(setImmediate);
    assert.deepEqual(paths, before);
  }
});

test('离线玩家标签点击后立即切换并关闭，选对侧玩家时互换双方，取消保留原选择', () => {
  const { page } = createClient('offline', { getStorageSync: () => '' });
  const target = dataset => ({ currentTarget: { dataset } });
  const pair = () => [page.data.fromIndex, page.data.toIndex];
  page.onLoad();
  page.onAmountInput({ detail: { value: '2.75' } });

  page.openPlayerPicker(target({ role: 'to' }));
  assert.equal(page.data.pickerRole, 'to');
  page.closePlayerPicker();
  assert.equal(page.data.pickerRole, '');
  assert.deepEqual(pair(), [0, 1]);
  assert.equal(page.data.amount, '2.75');

  page.openPlayerPicker(target({ role: 'to' }));
  page.selectPlayerTag(target({ index: 0 }));
  assert.equal(page.data.pickerRole, '');
  assert.deepEqual(pair(), [1, 0]);
  assert.equal(page.data.amount, '2.75');

  page.openPlayerPicker(target({ role: 'from' }));
  page.selectPlayerTag(target({ index: 0 }));
  assert.equal(page.data.pickerRole, '');
  assert.deepEqual(pair(), [0, 1]);
  assert.equal(page.data.amount, '2.75');
});

test('单机页三人记分、重进、撤销和重开都只读写本机；写入失败时可原样重试', () => {
  const storage = new Map();
  let failWrite = false;
  let confirm = false;
  const errors = [];
  const runtime = {
    getStorageSync: key => structuredClone(storage.get(key)),
    setStorageSync(key, value) {
      if (failWrite) throw new Error('storage full');
      storage.set(key, structuredClone(value));
    },
    showModal(options) {
      if (options.showCancel === false) errors.push(options.title);
      options.success?.({ confirm });
      options.complete?.();
    }
  };
  const open = () => {
    const { page } = createClient('offline', runtime);
    page.onLoad();
    page.onShow();
    assert.equal(page.data.ready, true);
    return page;
  };
  const input = value => ({ detail: { value } });
  const target = dataset => ({ currentTarget: { dataset } });
  const score = (page, amount) => { page.onAmountInput(input(amount)); page.record(); };
  const balances = page => Array.from(page.data.players, p => p.score);

  let page = open();
  page.editName(target({ id: 1 }));
  page.onNameInput(input('小明'));
  page.saveName();
  page.editName(target({}));
  page.onNameInput(input('小红'));
  page.saveName();
  score(page, '6.75');
  page.openPlayerPicker(target({ role: 'to' }));
  page.selectPlayerTag(target({ index: 2 }));
  page.openPlayerPicker(target({ role: 'from' }));
  page.selectPlayerTag(target({ index: 1 }));
  failWrite = true;
  score(page, '6.75');
  assert.deepEqual(errors, ['未能保存']);
  assert.equal(page.data.amount, '6.75');
  assert.deepEqual(balances(page), [-6.75, 6.75, 0]);
  failWrite = false;
  page.record();
  page = open();
  assert.deepEqual(balances(page), [-6.75, 0, 6.75]);
  assert.equal(page.data.settlement.length, 1);
  const { from, to, amount } = page.data.settlement[0];
  assert.deepEqual([from, to, amount], ['小明', '小红', 6.75]);
  assert.deepEqual(Array.from(page.data.entries, e => e.id), [2, 1]);
  // 取消撤销第一笔不改变账本，确认后精确撤销第一笔（非最后一笔）
  page.undo(target({ id: 1 }));
  assert.equal(page.data.entryCount, 2);
  confirm = true;
  page.undo(target({ id: 1 }));
  assert.deepEqual(balances(open()), [0, -6.75, 6.75]);
  assert.deepEqual(Array.from(open().data.entries, e => e.id), [2]);

  // 结算本局：归档到离线战绩、弹出结算单，并保留当前三位玩家清零积分
  let copied = '';
  const clipboardRuntime = {
    ...runtime,
    setClipboardData: ({ data, success }) => { copied = data; success?.(); }
  };
  const settledPage = createClient('offline', clipboardRuntime).page;
  settledPage.onLoad();
  settledPage.settleBook();
  assert.ok(settledPage.data.settledSummary);
  assert.equal(settledPage.data.settledSummary.entryCount, 1);
  assert.deepEqual(Array.from(settledPage.data.players, p => [p.name, p.score]), [['小明', 0], ['玩家2', 0], ['小红', 0]]);
  settledPage.copySettledBill();
  assert.match(copied, /玩家2 → 小红：6\.75 分/);

  // 独立离线战绩页可断网读取、查看详情、复制、原班再来一局并删除
  const navLog = [];
  let modalCalls = 0;
  const historyRuntime = {
    ...clipboardRuntime,
    navigateTo: ({ url }) => navLog.push(`to:${url}`),
    navigateBack: () => navLog.push('back'),
    showModal(options) {
      modalCalls++;
      return runtime.showModal(options);
    }
  };
  const historyPage = createClient('offline-history', historyRuntime).page;
  historyPage.onLoad();
  historyPage.onShow();
  assert.equal(historyPage.data.records.length, 1);
  assert.equal(historyPage.data.totalEntries, 1);
  const recordId = historyPage.data.records[0].id;
  historyPage.openDetail(target({ id: recordId }));
  assert.equal(historyPage.data.detailRecord.id, recordId);
  copied = '';
  historyPage.copyBill(target({ id: recordId }));
  assert.match(copied, /离线记分本/);

  // 当前记分本已清空为 2 人且无流水时，直接原班再开（不弹覆盖确认）
  settledPage.newBook();
  assert.equal(open().data.players.length, 2);
  const modalsBeforeDirectReplay = modalCalls;
  historyPage.replayWithPlayers(target({ id: recordId }));
  assert.equal(modalCalls, modalsBeforeDirectReplay);
  assert.equal(navLog[navLog.length - 1], 'to:/pages/offline/index');
  // 已打开的离线页在 onShow 时会自动同步原班 3 人名单（按原座位顺序）
  settledPage.onShow();
  assert.deepEqual(Array.from(settledPage.data.players, p => p.name), ['小明', '玩家2', '小红']);
  assert.equal(settledPage.data.entryCount, 0);

  // 当前记分本有未结算流水时，再开一局须先确认；取消保留原局，确认才覆盖
  score(settledPage, '4');
  assert.equal(open().data.entryCount, 1);
  confirm = false;
  historyPage.replayWithPlayers(target({ id: recordId }));
  assert.equal(open().data.entryCount, 1);
  confirm = true;
  historyPage.replayWithPlayers(target({ id: recordId }));
  assert.equal(open().data.entryCount, 0);
  assert.deepEqual(Array.from(open().data.players, p => p.name), ['小明', '玩家2', '小红']);

  historyPage.deleteRecord(target({ id: recordId }));
  assert.equal(historyPage.data.records.length, 0);
  assert.equal(historyPage.data.detailRecord, null);

  // 快捷分值填充与无流水玩家删除（含选中索引安全重算）
  settledPage.onShow();
  settledPage.selectQuickScore(target({ val: '40' }));
  assert.equal(settledPage.data.amount, '40');
  settledPage.openPlayerPicker(target({ role: 'to' }));
  settledPage.selectPlayerTag(target({ index: 2 }));
  settledPage.editName(target({ id: 3 }));
  assert.equal(settledPage.data.canDeleteEditing, true);
  confirm = true;
  settledPage.deleteEditingPlayer();
  assert.equal(settledPage.data.players.length, 2);
  assert.notEqual(settledPage.data.fromIndex, settledPage.data.toIndex);
  assert.ok(settledPage.data.players[settledPage.data.fromIndex] && settledPage.data.players[settledPage.data.toIndex]);
  // 只剩 2 人时不允许继续删除
  settledPage.editName(target({ id: 1 }));
  assert.equal(settledPage.data.canDeleteEditing, false);
  assert.match(settledPage.data.deleteDisabledTip, /2 位/);
  settledPage.cancelName();

  // 重新加回第 3 人验证清分重开与清空重开
  settledPage.editName(target({}));
  settledPage.onNameInput(input('小红'));
  settledPage.saveName();
  score(settledPage, '3');
  assert.equal(open().data.entryCount, 1);
  // 已有流水的玩家不可删除
  settledPage.editName(target({ id: settledPage.data.players[0].id }));
  assert.equal(settledPage.data.canDeleteEditing, false);
  assert.match(settledPage.data.deleteDisabledTip, /已有记分/);
  settledPage.cancelName();

  settledPage.resetKeepPlayers();
  assert.equal(open().data.entryCount, 0);
  assert.equal(open().data.players.length, 3);

  confirm = false;
  settledPage.newBook();
  assert.equal(open().data.players.length, 3);
  confirm = true;
  settledPage.newBook();
  assert.equal(open().data.entryCount, 0);
  assert.deepEqual(balances(open()), [0, 0]);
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

test('同分时四个玩家和后台的结算顺序一致，自己的房间卡片仍在首位', async () => {
  const admin = await import('../packages/admin/src/utils/settle.js');
  const players = [
    { user_id: 12, nickname: '丁', score: 10 },
    { user_id: 11, nickname: '乙', score: -10 },
    { user_id: 3, nickname: '丙', score: 10 },
    { user_id: 2, nickname: '甲', score: -10 }
  ];
  const paths = [{ from: '甲', to: '丙', amount: 10 }, { from: '乙', to: '丁', amount: 10 }];
  for (const viewer of players) {
    const { app, page } = createClient('room');
    app.globalData.userInfo = { id: viewer.user_id };
    page.applyRoomData({ ...snapshot(1, 0, 1), players });
    assert.equal(page.data.players[0].user_id, viewer.user_id);
    assert.deepEqual(Array.from(page.data.sortedPlayers, p => p.user_id), [3, 12, 2, 11]);
    assert.equal(page.data.mvpPlayer.user_id, 3);
    assert.deepEqual(page.data.settleSchemes, paths);
    assert.deepEqual(admin.calculateSettleSchemes(page.data.players, 0), paths);
    assert.match(page.onShareAppMessage().title, /【丙】/);
  }
  // 指定代收人后才形成的同分也按 ID 排序。
  const withTea = players.map(p => p.user_id === 3 ? { ...p, score: 8 } : p);
  const mini = require('../packages/miniprogram/utils/settle');
  for (const { calculateSettleSchemes } of [mini, admin]) {
    assert.deepEqual(calculateSettleSchemes(withTea, 2, 3), paths);
  }
});

test('复制和分享结算单使用昵称（备注），同备注也能区分，清空后恢复原昵称', () => {
  let text;
  const { app, page } = createClient('room', { setClipboardData({ data }) { text = data; } });
  app.globalData.userInfo = { id: 1 };
  const state = snapshot(1, 0, 1);
  state.room.accumulated_tea_money = 2;
  state.players = [
    { user_id: 1, nickname: '甲', score: 0 },
    { user_id: 2, nickname: '乙', score: -10 },
    { user_id: 3, nickname: '丙', score: 8 }
  ];
  page.applyRoomData(state);
  page.onSelectTeaRecipient({ currentTarget: { dataset: { id: 3 } } });
  app.setFriendRemarks({ 2: '老友', 3: '老友' });
  page._refreshRemarkDisplays();
  page.copySettleBillText();
  assert.match(text, /大赢家：丙（老友）/);
  assert.match(text, /1\. 丙（老友）：\+8 分/);
  assert.match(text, /2\. 甲：0 分/);
  assert.match(text, /由 丙（老友） 代收/);
  assert.match(text, /乙（老友） ➔ 丙（老友）：10 分/);
  assert.match(page.onShareAppMessage().title, /【丙（老友）】/);
  assert.equal(page.data.mvpPlayer.nickname, '老友');
  assert.equal(page.data.hasSettleRemarks, true);
  app.setFriendRemarks({});
  page._refreshRemarkDisplays();
  page.copySettleBillText();
  assert.equal(page.data.hasSettleRemarks, false);
  assert.doesNotMatch(text, /老友|（）/);
  assert.match(text, /乙 ➔ 丙：10 分/);
});

test('百分比茶水按最小分值四舍五入，记分弹窗跟随剩余额度更新', () => {
  const { page } = createClient('room');
  const state = snapshot(1, 0);
  Object.assign(state.room, { tea_mode: 1, tea_money_per_tx: 5, accumulated_tea_money: 0 });
  page.applyRoomData(state);
  page.setData({ showScoreModal: true });
  page.onScoreValueChange({ detail: '82.10' });
  assert.equal(page.data.previewTeaDeducted, 4.11);
  assert.equal(page.data.previewActualReceive, 77.99);
  page.applyRoomData({ ...state, room: { ...state.room, version: 2, accumulated_tea_money: 9.98 } });
  assert.equal(page.data.previewTeaDeducted, 0.02);
  assert.equal(page.data.previewActualReceive, 82.08);
  page.onTeaSwitchChange({ detail: false });
  assert.equal(page.data.previewTeaDeducted, 0);
  assert.equal(page.data.previewActualReceive, 82.1);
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

test('战绩中心先秒出本地缓存再静默刷新，忽略过期的筛选回包', async () => {
  const storage = new Map();
  const requests = [];
  const runtime = {
    getStorageSync: key => structuredClone(storage.get(key) ?? ''),
    setStorageSync: (key, value) => storage.set(key, structuredClone(value)),
    removeStorageSync: key => storage.delete(key),
    request: req => requests.push(req)
  };

  const first = createClient('profile', runtime);
  first.app.globalData.userInfo = { id: 7, nickname: '阿龙', avatar_url: '' };
  first.page.onLoad();
  assert.equal(requests.length, 1);
  respond(requests[0], {
    history: [{ room_id: 10, room_code: 'AAA111', owner_id: 7, final_score: 20, accumulated_tea_money: 0, created_at: '2026-12-10 04:00:00' }],
    friends: [{ friend_id: 8, nickname: '牌友', avatar_url: '', play_count: 1, net_score: -20 }],
    summary: { total: 1, wins: 1, losses: 0, total_score: 20 }
  });
  await new Promise(setImmediate);

  // 二次进入：未等网络返回即 0ms 渲染上次缓存，同时静默拉新数据
  const second = createClient('profile', runtime);
  second.app.globalData.userInfo = { id: 7, nickname: '阿龙', avatar_url: '' };
  second.page.onLoad();
  assert.equal(second.page.data.totalScore, 20);
  assert.equal(second.page.data.historyRooms.length, 1);
  assert.equal(second.page.data.isLoading, false);
  assert.equal(requests.length, 2);

  // 切到“本周”后，上一条“全部”的迟到回包不能覆盖当前“本周”结果
  second.page.switchTimeRange({ currentTarget: { dataset: { key: 'week' } } });
  assert.equal(requests.length, 3);
  respond(requests[2], {
    history: [],
    friends: [],
    summary: { total: 0, wins: 0, losses: 0, total_score: 0 }
  });
  await new Promise(setImmediate);
  respond(requests[1], {
    history: [{ room_id: 99, room_code: 'OLD999', owner_id: 7, final_score: 99, accumulated_tea_money: 0, created_at: '2026-12-10 04:00:00' }],
    friends: [],
    summary: { total: 1, wins: 1, losses: 0, total_score: 99 }
  });
  await new Promise(setImmediate);
  assert.equal(second.page.data.timeRange, 'week');
  assert.equal(second.page.data.totalScore, 0);
  assert.equal(second.page.data.historyRooms.length, 0);
});

test('房间页与我的战友页共享持久化好友备注，修改和清空均实时更新显示', async () => {
  const storage = new Map();
  const requests = [];
  const runtime = {
    getStorageSync: key => structuredClone(storage.get(key) ?? ''),
    setStorageSync: (key, value) => storage.set(key, structuredClone(value)),
    removeStorageSync: key => storage.delete(key),
    request: req => requests.push(req)
  };

  // 1. 房间页给真实好友添加备注：保存后玩家卡与流水立即切换为备注名
  const roomClient = createClient('room', runtime);
  roomClient.app.globalData.userInfo = { id: 1, nickname: '我', avatar_url: '' };
  roomClient.page.data.roomId = 9;
  roomClient.page.data.myUserId = 1;
  roomClient.page.applyRoomData({
    room: { id: 9, version: 2, status: 0, total_tea_money: 0, tea_money_per_tx: 0 },
    players: [
      { user_id: 1, nickname: '我', score: -10 },
      { user_id: 2, nickname: '玩家_1232', score: 10 }
    ],
    transactions: [
      { id: 1, from_user_id: 1, from_nickname: '我', to_user_id: 2, to_nickname: '玩家_1232', amount: 10, tea_deducted: 0, is_undone: 0, created_at: '2026-12-10 08:00:00' }
    ]
  });
  await new Promise(setImmediate);

  roomClient.page.onOpenRemarkModal({ currentTarget: { dataset: { user: roomClient.page.data.players[1] } } });
  roomClient.page.onRemarkInput({ detail: '老王' });
  roomClient.page.submitFriendRemark();
  assert.equal(requests.length, 1);
  assert.ok(requests[0].url.endsWith('/api/user/remark'));
  assert.deepEqual({ ...requests[0].data }, { target_user_id: 2, remark: '老王' });
  respond(requests[0], { target_user_id: 2, remark: '老王' });
  await new Promise(setImmediate);

  assert.equal(roomClient.page.data.players[1].nickname, '老王');
  assert.equal(roomClient.page.data.players[1].raw_nickname, '玩家_1232');
  assert.equal(roomClient.page.data.displayTransactions[0].to_nickname, '老王');

  // 2. 战绩中心我的战友页：加载服务端 remarks 后显示备注，支持修改与清空恢复原名
  const profileClient = createClient('profile', runtime);
  profileClient.app.globalData.userInfo = { id: 1, nickname: '我', avatar_url: '' };
  profileClient.page.onLoad();
  respond(requests[1], {
    history: [{ room_id: 9, room_code: 'AAA999', owner_id: 2, owner_nickname: '玩家_1232', final_score: -10, accumulated_tea_money: 0, created_at: '2026-12-10 08:00:00' }],
    friends: [{ friend_id: 2, nickname: '玩家_1232', avatar_url: '', play_count: 1, net_score: 10 }],
    remarks: { '2': '老王' },
    summary: { total: 1, wins: 0, losses: 1, total_score: -10 }
  });
  await new Promise(setImmediate);

  const friendRow = profileClient.page.data.friendsList.find(f => f.friend_id === 2);
  assert.equal(friendRow.nickname, '老王');
  assert.equal(friendRow.raw_nickname, '玩家_1232');
  assert.equal(profileClient.page.data.historyRooms[0].owner_nickname, '老王');

  profileClient.page.onOpenRemarkModal({ currentTarget: { dataset: { friend: friendRow } } });
  profileClient.page.onClearRemarkInput();
  profileClient.page.submitFriendRemark();
  respond(requests[2], { target_user_id: 2, remark: '' });
  await new Promise(setImmediate);

  const restoredRow = profileClient.page.data.friendsList.find(f => f.friend_id === 2);
  assert.equal(restoredRow.nickname, '玩家_1232');
  assert.equal(restoredRow.remark, '');
  assert.equal(profileClient.page.data.historyRooms[0].owner_nickname, '玩家_1232');
});

test('小程序每个页面的 WXML 事件都有对应的 Page 方法', () => {
  const base = resolve(__dirname, '../packages/miniprogram');
  function readTemplate(file) {
    return readFileSync(file, 'utf8').replace(/<include\s+src="([^"]+)"\s*\/>/g,
      (_, name) => readTemplate(resolve(dirname(file), name)));
  }
  for (const path of JSON.parse(readFileSync(resolve(base, 'app.json'))).pages) {
    const { page } = createClient(path.split('/')[1]);
    const wxml = readTemplate(resolve(base, path + '.wxml'));
    for (const [, name] of wxml.matchAll(/(?:bind|catch):?[\w-]+="([\w]+)"/g)) {
      assert.equal(typeof page[name], 'function', path + ' ' + name);
    }
  }
});

test('战绩翻页只追加记录，保留首页的统计和好友排名', async () => {
  const { app, page } = createClient('profile');
  app.globalData.userInfo = user;
  page.data.limit = 1;
  const urls = [];
  app.request = async ({ url }) => {
    urls.push(url);
    if (urls.length > 1) return { history: [{ id: 2, owner_id: 1, final_score: -4 }] };
    return {
      summary: { total: 2, wins: 1, losses: 1, total_score: 2 },
      friends: [{ friend_id: 3, nickname: '好友', net_score: -2 }],
      history: [{ id: 1, owner_id: 3, final_score: 6 }]
    };
  };
  page.loadProfileData(true);
  await new Promise(setImmediate);
  const friends = page.data.friendsList;
  assert.equal(friends.length, 2);
  page.loadProfileData();
  await new Promise(setImmediate);
  assert.match(urls[1], /history_only=1/);
  assert.equal(page.data.historyRooms.length, 2);
  assert.equal(page.data.totalScore, 2);
  assert.equal(page.data.totalGames, 2);
  assert.equal(page.data.friendsList, friends);
  assert.equal(page.data.hasOwnedRoom, true);
});

test('小程序静态依赖检查：所有本地 require、WXML include 和 WXSS @import 均有效且兼容过滤未使用文件', () => {
  const base = resolve(__dirname, '../packages/miniprogram');
  const skipDirs = new Set(['node_modules', 'miniprogram_npm']);
  const files = [];
  (function walk(dir) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (skipDirs.has(entry.name)) continue;
      const full = resolve(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else files.push(full);
    }
  })(base);

  for (const file of files) {
    if (file.endsWith('components/ec-canvas/echarts.js')) continue;
    const content = readFileSync(file, 'utf8');
    if (file.endsWith('.js')) {
      // 禁止立即调用 require('...')(...) 或对象展开 ...require(...)，避免微信开启 ignoreUploadUnusedFiles 时漏打包模块
      assert.doesNotMatch(
        content,
        /\.\.\.\s*require\s*\(|require\s*\(\s*['"][^'"]+['"]\s*\)\s*\(/,
        `${file} 使用了微信静态分析可能忽略的链式 require 调用`
      );
      for (const [, , spec] of content.matchAll(/\brequire\s*\(\s*(['"])([^'"]+)\1\s*\)/g)) {
        if (!spec.startsWith('.')) continue;
        const target = resolve(dirname(file), spec);
        const found = existsSync(target) || existsSync(target + '.js') || existsSync(resolve(target, 'index.js'));
        assert.ok(found, `${file} 中的 require('${spec}') 目标不存在`);
      }
    } else if (file.endsWith('.wxml')) {
      for (const [, spec] of content.matchAll(/<(?:include|import)\s+src="([^"]+)"/g)) {
        assert.ok(existsSync(resolve(dirname(file), spec)), `${file} 中的 WXML 引用 ${spec} 不存在`);
      }
    } else if (file.endsWith('.wxss')) {
      for (const [, , spec] of content.matchAll(/@import\s+(['"])([^'"]+)\1\s*;/g)) {
        assert.ok(existsSync(resolve(dirname(file), spec)), `${file} 中的 WXSS 引用 ${spec} 不存在`);
      }
    }
  }
});

test('房间页完整交互：茶水配置、虚拟牌友代记与改名、成员移出与退房、被移出清理定时器、二维码与结算校验', async () => {
  const requests = [];
  const modals = [];
  const toasts = [];
  const launches = [];
  const clipboard = [];
  const { app, page } = createClient('room', {
    request(req) { requests.push(req); },
    showModal(opt) { modals.push(opt); opt.success?.({ confirm: true }); },
    showToast(opt) { toasts.push(opt.title); },
    reLaunch(opt) { launches.push(opt.url); },
    setClipboardData(opt) { clipboard.push(opt.data); opt.success?.(); }
  });

  app.globalData.userInfo = { id: 1, nickname: '房主甲', avatar_url: '' };
  page.onLoad({ room_id: '8', room_code: 'RM8888', is_owner: 'true', status: '0' });
  page.applyRoomData({
    room: { id: 8, room_code: 'RM8888', owner_id: 1, version: 2, status: 0, total_tea_money: 0, tea_money_per_tx: 0, accumulated_tea_money: 0, tea_mode: 0 },
    players: [
      { user_id: 1, nickname: '房主甲', score: 0, is_guest: 0, has_tx: 0 },
      { user_id: 2, nickname: '牌友乙', score: 0, is_guest: 0, has_tx: 0 },
      { user_id: 3, nickname: '老王', score: 0, is_guest: 1, has_tx: 0 }
    ],
    transactions: []
  });

  // 1. 二维码弹窗与复制房号
  page.showQRCodePopup();
  assert.equal(page.data.showQRCode, true);
  assert.match(requests[0].url, /\/api\/room\/qrcode\?room_code=RM8888/);
  respond(requests.shift(), { qrCodeUrl: 'https://cdn.example/qr.png' });
  await new Promise(setImmediate);
  assert.equal(page.data.qrCodeUrl, 'https://cdn.example/qr.png');
  page.showQRCodePopup();
  assert.equal(requests.length, 0);
  page.copyRoomCode();
  assert.equal(clipboard[0], 'RM8888');
  page.onCloseQRCode();
  assert.equal(page.data.showQRCode, false);

  // 2. 设置茶水规则（百分比模式 + 小数规范化）
  page.showTeaPopup();
  page.onTotalTeaChange({ detail: '50.129' });
  assert.equal(page.data.inputTotalTea, '50.12');
  page.changeTeaMode({ currentTarget: { dataset: { mode: '1' } } });
  page.onPerTxTeaChange({ detail: '10' });
  page.submitTeaConfig();
  assert.match(requests[0].url, /\/api\/room\/set-tea$/);
  assert.deepEqual({ ...requests[0].data }, { room_id: 8, total_tea_money: 50.12, tea_money_per_tx: 10, tea_mode: 1 });
  respond(requests.shift(), { ok: true });
  await new Promise(setImmediate);
  assert.equal(page.data.showTeaModal, false);

  // 3. 虚拟牌友添加与改名
  page.showAddGuestPopup();
  page.onGuestNicknameChange({ detail: '三叔' });
  page.submitAddGuest();
  assert.match(requests[0].url, /\/api\/room\/guest\/add$/);
  assert.deepEqual({ ...requests[0].data }, { room_id: 8, nickname: '三叔' });
  respond(requests.shift(), { ok: true });
  await new Promise(setImmediate);
  assert.equal(page.data.showAddGuestModal, false);

  page.onOpenRenameGuest({ currentTarget: { dataset: { user: page.data.guestPlayers[0] } } });
  page.onRenameGuestInput({ detail: '王叔' });
  page.submitRenameGuest();
  assert.match(requests[0].url, /\/api\/room\/guest\/rename$/);
  assert.deepEqual({ ...requests[0].data }, { room_id: 8, target_user_id: 3, nickname: '王叔' });
  respond(requests.shift(), { ok: true });
  await new Promise(setImmediate);
  assert.equal(page.data.showRenameGuestModal, false);

  // 4. 房主代虚拟牌友出分模式切换与快捷分值
  page.onOpenGuestProxyScore({ currentTarget: { dataset: { user: page.data.guestPlayers[0] } } });
  assert.equal(page.data.scoreMode, 'guest_pay_out');
  assert.equal(page.data.selectedPayerId, 3);
  page.onSelectProxyRecipient({ currentTarget: { dataset: { id: '2' } } });
  assert.equal(page.data.proxyRecipientId, 2);
  page.onQuickScoreTap({ currentTarget: { dataset: { val: '20' } } });
  assert.equal(page.data.inputScore, '20');
  page.switchScoreMode({ currentTarget: { dataset: { mode: 'pay_to_target' } } });
  assert.equal(page.data.scoreMode, 'pay_to_target');
  assert.equal(page.data.selectedPayerId, 1);
  page.onCloseScorePopup();

  // 5. 移出成员与转让房主
  page.onKickMember({ currentTarget: { dataset: { user: page.data.players[1] } } });
  assert.match(requests[0].url, /\/api\/room\/kick$/);
  assert.deepEqual({ ...requests[0].data }, { room_id: 8, target_user_id: 2 });
  respond(requests.shift(), { ok: true });
  await new Promise(setImmediate);

  page.onTransferOwner({ currentTarget: { dataset: { user: page.data.players[1] } } });
  assert.match(requests[0].url, /\/api\/room\/transfer-owner$/);
  assert.deepEqual({ ...requests[0].data }, { room_id: 8, target_user_id: 2 });
  respond(requests.shift(), { ok: true });
  await new Promise(setImmediate);

  // 6. 成为普通成员后被移出时，应停止对局时长定时器并返回大厅
  page.startDurationTimer();
  assert.ok(page.durationTimer);
  page.applyRoomData({
    room: { id: 8, room_code: 'RM8888', owner_id: 2, version: 3, status: 0, total_tea_money: 0, tea_money_per_tx: 0, accumulated_tea_money: 0 },
    players: [{ user_id: 2, nickname: '牌友乙', score: 0, is_guest: 0, has_tx: 0 }],
    transactions: []
  });
  assert.equal(page._kickedHandled, true);
  assert.equal(page.durationTimer, null);
  assert.equal(launches[0], '/pages/index/index');

  // 7. 普通成员主动退房同样停止定时器并返回大厅
  page._kickedHandled = false;
  page.data.isOwner = false;
  page.data.roomInfo = { id: 8, status: 0 };
  page.startDurationTimer();
  assert.ok(page.durationTimer);
  page.onLeaveRoom();
  assert.match(requests[0].url, /\/api\/room\/leave$/);
  respond(requests.shift(), { ok: true });
  await new Promise(setImmediate);
  assert.equal(page.durationTimer, null);
  page.onUnload();
});
