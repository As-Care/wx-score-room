const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { createRequire } = require('node:module');
const { resolve } = require('node:path');
const { runInNewContext } = require('node:vm');

const pagePath = resolve(__dirname, '../packages/miniprogram/pages/room/index.js');
const pageSource = readFileSync(pagePath, 'utf8');
const players = [1, 2, 3].map(user_id => ({ user_id, nickname: '玩家' + user_id, score: 0 }));
const timestamp = '2026-01-01 00:00:00';
// The latest transaction has a smaller ID. The other 64 share a timestamp.
const history = [1, ...Array.from({ length: 64 }, (_, i) => 65 - i)].map((id, i) => ({
  id, created_at: i === 0 ? timestamp : '2025-12-31 23:59:59',
  from_user_id: i < 30 ? 2 : 1, to_user_id: 3, amount: 1, tea_deducted: 0,
  round_no: 65 - i, is_undone: 0
}));

function billPage(rows, offset = 0, version = 65) {
  const hasMore = rows.length > offset + 30;
  return {
    version, transactions: rows.slice(offset, offset + 30),
    bill_page: { has_more: hasMore, next_cursor: hasMore ? 'after-' + rows[offset + 29].id : null }
  };
}

function snapshot(rows = history, version = 65) {
  const valid = rows.filter(row => row.is_undone === 0);
  return {
    ...billPage(rows, 0, version), has_update: true, players,
    room: { id: 5, version, status: 0, created_at: '2025-12-31 22:00:00' },
    bill_stats: {
      total_count: rows.length, valid_count: valid.length, last_valid_at: valid[0].created_at,
      player_totals: players.map(({ user_id }) => {
        const income = valid.filter(t => t.to_user_id === user_id).length;
        const expense = valid.filter(t => t.from_user_id === user_id).length;
        return { user_id, count: income + expense, income, expense, net: income - expense };
      })
    }
  };
}

function createRoom() {
  const requests = [];
  const app = {
    globalData: { userInfo: { id: 1 }, theme: 'light' },
    request({ url }) {
      return new Promise((resolve, reject) => requests.push({ url: new URL(url, 'http://local.test'), resolve, reject }));
    }
  };
  let page;
  runInNewContext(pageSource, {
    Page(value) { page = value; }, getApp: () => app, wx: { showToast() {}, nextTick: fn => fn() },
    require: createRequire(pagePath), setTimeout, clearTimeout, setInterval, clearInterval, console
  }, { filename: pagePath });
  page.setData = (changes, done) => { Object.assign(page.data, changes); done?.(); };
  page.selectComponent = () => ({ init() {} });
  page.data.roomId = 5;
  page.data.myUserId = 1;
  page.isPageVisible = true;
  return { page, requests };
}

const tick = () => new Promise(setImmediate);
const ids = rows => Array.from(rows, tx => tx.id);

test('首屏只显示最近 30 笔，翻页失败可用同一游标重试，连续点击只加载一次', async () => {
  const { page, requests } = createRoom();
  page.pollRoomData();
  const poll = requests.shift();
  assert.equal(poll.url.searchParams.get('bill_paged'), '1');
  poll.resolve(snapshot());
  await tick();
  assert.deepEqual(ids(page.data.displayTransactions), ids(history.slice(0, 30)));
  assert.equal(page.data.validTxCount, 65);
  assert.equal(page.data.displayTransactions[0].round_name, 'R65');
  assert.equal(page.data.billHasMore, true);
  for (const offset of [30, 60]) {
    page.onLoadMoreBills();
    page.onLoadMoreBills();
    assert.equal(requests.length, 1);
    let pending = requests.shift();
    assert.equal(pending.url.searchParams.get('cursor'), 'after-' + history[offset - 1].id);
    if (offset === 30) {
      pending.reject(new Error('断网'));
      await tick();
      assert.equal(page.data.billLoadError, true);
      assert.equal(page.data.billLoading, false);
      assert.deepEqual(ids(page.data.displayTransactions), ids(history.slice(0, 30)));
      page.onLoadMoreBills();
      pending = requests.shift();
      assert.equal(pending.url.searchParams.get('cursor'), 'after-' + history[29].id);
    }
    pending.resolve(billPage(history, offset));
    await tick();
    assert.deepEqual(ids(page.data.displayTransactions), ids(history.slice(0, offset + 30)));
  }
  assert.equal(page.data.billHasMore, false);
  page.onLoadMoreBills();
  assert.equal(requests.length, 0);
});

test('切换到个人账单可看到总账单首屏之外的流水，晚到的总账单分页结果被忽略', async () => {
  const { page, requests } = createRoom();
  page.applyRoomData(snapshot());
  page.onLoadMoreBills();
  const previous = requests.shift();
  page.switchBillTab({ currentTarget: { dataset: { tab: 'personal' } } });
  const personal = history.filter(tx => tx.from_user_id === 1 || tx.to_user_id === 1);
  const first = requests.shift();
  assert.equal(first.url.searchParams.get('user_id'), '1');
  first.resolve(billPage(personal));
  await tick();
  previous.resolve(billPage(history, 30));
  await tick();
  assert.equal(page.data.activeBillTab, 'personal');
  assert.deepEqual(ids(page.data.displayTransactions), ids(personal.slice(0, 30)));
  page.onLoadMoreBills();
  const more = requests.shift();
  assert.equal(more.url.searchParams.get('user_id'), '1');
  assert.equal(more.url.searchParams.get('cursor'), 'after-' + personal[29].id);
  more.resolve(billPage(personal, 30));
  await tick();
  assert.deepEqual(ids(page.data.displayTransactions), ids(personal));
  assert.equal(page.data.billHasMore, false);
});

test('已翻页时记入新流水，旧页仍可继续向后翻，无漏项或重复', async () => {
  const { page, requests } = createRoom();
  page.applyRoomData(snapshot());
  page.onLoadMoreBills();
  requests.shift().resolve(billPage(history, 30));
  await tick();
  const updated = [{ ...history[0], id: 66, round_no: 66 }, ...history];
  page.applyRoomData(snapshot(updated, 66));
  await tick();
  assert.deepEqual(ids(page.data.displayTransactions), ids(updated.slice(0, 61)));
  page.onLoadMoreBills();
  const more = requests.shift();
  assert.equal(more.url.searchParams.get('cursor'), 'after-' + history[59].id);
  more.resolve(billPage(updated, 61, 66));
  await tick();
  assert.deepEqual(ids(page.data.displayTransactions), ids(updated));
});

test('已加载历史页中的流水被撤销，撤销状态与全房局号都会更新', async () => {
  const { page, requests } = createRoom();
  page.applyRoomData(snapshot());
  page.onLoadMoreBills();
  requests.shift().resolve(billPage(history, 30));
  await tick();

  const undoneAt = 45;
  const updated = history.map((tx, i) => ({
    ...tx, is_undone: Number(i === undoneAt),
    round_no: i === undoneAt ? null : tx.round_no - Number(i < undoneAt)
  }));
  page.applyRoomData(snapshot(updated, 66));
  await tick();
  // Simulate any page(s) the client revalidates against the new version.
  for (let i = 0; requests.length && i < 5; i++) {
    const pending = requests.shift();
    const cursor = pending.url.searchParams.get('cursor');
    const offset = cursor ? updated.findIndex(t => 'after-' + t.id === cursor) + 1 : 0;
    assert.ok(!cursor || offset > 0);
    pending.resolve(billPage(updated, offset, 66));
    await tick();
  }
  assert.equal(requests.length, 0);
  assert.deepEqual(ids(page.data.displayTransactions), ids(updated.slice(0, 60)));
  assert.equal(page.data.displayTransactions[undoneAt].is_undone, 1);
  assert.equal(page.data.displayTransactions[undoneAt].round_name, '—');
  assert.equal(page.data.displayTransactions[0].round_name, 'R64');
  assert.equal(page.data.validTxCount, 64);
});

function settled(rows = history, version = 65) {
  const payload = snapshot(rows, version);
  payload.room.status = 1;
  payload.has_viewed_settle = 1;
  return payload;
}

test('短局在展开时复用首屏，处理茶水和撤销，主题与备注变化不重新计算', async () => {
  const { page, requests } = createRoom();
  page.applyRoomData(settled([
    { ...history[0], from_user_id: 3, to_user_id: 0, amount: 0.01 },
    { ...history[1], is_undone: 1 },
    { ...history[2], amount: 1.02, tea_deducted: 0.07 }
  ]));
  assert.equal(page.data.trendMounted, false);
  assert.equal(page._trend, undefined);
  page.toggleTrendChart();
  await tick();
  const trend = page._trend;
  const option = page.getChartOption();
  assert.deepEqual(option.xAxis.data, ['R0', 'R1', 'R2']);
  assert.deepEqual(option.series[1].data, [0, -1.02, -1.02]);
  assert.deepEqual(option.series[2].data, [0, 0.95, 0.94]);
  page.data.players[2].nickname = '李四';
  page.data.theme = 'dark';
  await page.drawTrendChart();
  assert.equal(page._trend, trend);
  assert.equal(page.getChartOption().series[2].name, '李四');
  assert.equal(requests.length, 0);
});

test('长局使用专用游标逐局还原，切换折叠与展开、重复绘制不会重复发请求', async () => {
  const { page, requests } = createRoom();
  page.applyRoomData(settled());
  assert.equal(requests.length, 0);
  page.toggleTrendChart();
  page.drawTrendChart();
  assert.equal(requests.length, 1);
  const first = requests.shift();
  assert.equal(first.url.pathname, '/api/room/trend');
  assert.equal(first.url.searchParams.get('room_id'), '5');
  const steps = history.map(t => [t.from_user_id, t.to_user_id, 100, 100]);
  first.resolve({ version: 65, steps: steps.slice(0, 60), next_cursor: 'old+page' });
  await tick();
  const next = requests.shift();
  assert.equal(next.url.searchParams.get('cursor'), 'old+page');
  next.resolve({ version: 65, steps: steps.slice(60), next_cursor: null });
  await tick();
  const option = page.getChartOption();
  assert.equal(option.xAxis.data.length, 66);
  assert.equal(option.series[0].data[1], -1);
  assert.deepEqual(Array.from(option.series, s => s.data.at(-1)), [-35, -30, 65]);
  assert.equal(page.data.trendLoading, false);
  page.toggleTrendChart();
  page.toggleTrendChart();
  assert.equal(requests.length, 0);
});

test('走势请求失败可以重试，旧版本响应无法覆盖新版本，卸载时释放图表', async () => {
  const { page, requests } = createRoom();
  page.applyRoomData(settled());
  page.toggleTrendChart();
  requests.shift().reject(new Error('断网'));
  await tick();
  assert.equal(page.data.isTrendExpanded, false);
  page.toggleTrendChart();
  const late = requests.shift();
  page.applyRoomData(settled(history.slice(0, 1), 66));
  await tick();
  late.resolve({ version: 65, steps: [], next_cursor: 'ignored' });
  await tick();
  assert.equal(page._trend.version, 66);
  assert.equal(page.data.isTrendExpanded, true);
  assert.equal(requests.length, 0);
  let disposed = false;
  page.chartInstance = { dispose() { disposed = true; } };
  page.onUnload();
  assert.equal(disposed, true);
});

test('旧服务端缺少走势接口时沿用原账单游标，已加载完整总账时无需请求', async () => {
  for (const loaded of [false, true]) {
    const { page, requests } = createRoom();
    const rows = history.slice(0, 35);
    page.applyRoomData(settled(rows));
    if (loaded) {
      page.onLoadMoreBills();
    } else {
      page.toggleTrendChart();
      requests.shift().reject({ statusCode: 404 });
      await tick();
    }
    const pending = requests.shift();
    assert.equal(pending.url.pathname, '/api/room/transactions');
    assert.equal(pending.url.searchParams.get('cursor'), 'after-' + rows[29].id);
    pending.resolve(billPage(rows, 30));
    await tick();
    if (loaded) page.toggleTrendChart();
    await tick();
    assert.equal(page.getChartOption().xAxis.data.length, 36);
    assert.equal(requests.length, 0);
  }
});

test('折叠时不加载 ECharts，展开后用真实图表库在模拟微信画布绘制并释放', async () => {
  const { page } = createRoom();
  const ecPath = resolve(__dirname, '../packages/miniprogram/components/ec-canvas/ec-canvas.js');
  const load = createRequire(ecPath);
  const chartPath = load.resolve('./echarts');
  const { transformSync } = createRequire(resolve(__dirname, '../packages/server/package.json'))('esbuild');
  const code = transformSync(readFileSync(ecPath, 'utf8'), { format: 'cjs' }).code;
  let definition;
  const ctx = new Proxy({ measureText: text => ({ width: String(text).length * 8 }) }, {
    get: (target, key) => target[key] ?? (() => {})
  });
  const canvas = { getContext: () => ctx, width: 340, height: 240 };
  const query = {
    in() { return this; }, select() { return this; }, fields() { return this; },
    exec(done) { done([{ node: canvas, width: 340, height: 240 }]); }
  };
  const wx = {
    getSystemInfoSync: () => ({ platform: 'ios', pixelRatio: 2, SDKVersion: '3.0.0' }),
    createSelectorQuery: () => query
  };
  runInNewContext(code, { Component(value) { definition = value; }, require: load, wx, console });
  const component = { ...definition.methods, data: { ec: page.data.ec }, setData: page.setData };
  page.selectComponent = () => component;
  page.applyRoomData(settled(history.slice(0, 4)));
  assert.equal(require.cache[chartPath], undefined);
  const oldWx = global.wx;
  global.wx = wx;
  try {
    definition.ready.call(component);
    assert.equal(require.cache[chartPath], undefined);
    page.toggleTrendChart();
    await tick();
    const chart = page.chartInstance;
    assert.equal(chart.getOption().series[2].data.at(-1), 4);
    page.toggleTrendChart();
    page.toggleTrendChart();
    assert.equal(page.chartInstance, chart);
    page.onUnload();
    assert.ok(chart.isDisposed());
  } finally {
    if (!page._unloaded) page.onUnload();
    if (oldWx === undefined) delete global.wx;
    else global.wx = oldWx;
  }
});

test('首次拿不到画布时收起提示，重试复用走势数据', async () => {
  const { page, requests } = createRoom();
  page.applyRoomData(settled(history.slice(0, 4)));
  page.selectComponent = () => ({ init(done) { done(null); } });
  page.toggleTrendChart();
  await tick();
  assert.equal(page.data.isTrendExpanded, false);
  assert.equal(page.data.trendMounted, false);
  const cached = page._trend;
  let started = false;
  page.selectComponent = () => ({ init() { started = true; } });
  page.toggleTrendChart();
  assert.ok(started);
  assert.equal(page._trend, cached);
  assert.equal(requests.length, 0);
});

test('ec-canvas 等待新旧画布 setData 完成后再查询节点，导出失败时安全回调 fail', () => {
  const ecPath = resolve(__dirname, '../packages/miniprogram/components/ec-canvas/ec-canvas.js');
  const load = createRequire(ecPath);
  const { transformSync } = createRequire(resolve(__dirname, '../packages/server/package.json'))('esbuild');
  const code = transformSync(readFileSync(ecPath, 'utf8'), { format: 'cjs' }).code;
  let definition;
  let queried = false;
  let pendingRender;
  const wx = {
    getSystemInfoSync: () => ({ platform: 'ios', pixelRatio: 2, SDKVersion: '3.0.0' }),
    createSelectorQuery: () => ({
      in() { return this; },
      select() { return this; },
      fields() { return this; },
      exec(done) { queried = true; done([null]); }
    })
  };
  runInNewContext(code, { Component(value) { definition = value; }, require: load, wx, console });
  const component = {
    ...definition.methods,
    data: { isUseNewCanvas: false, forceUseOldCanvas: false, ec: { lazyLoad: true } },
    setData(changes, done) {
      Object.assign(this.data, changes);
      pendingRender = done;
    }
  };
  let callbackArg = 'unset';
  component.init(arg => { callbackArg = arg; });
  assert.equal(component.data.isUseNewCanvas, true);
  assert.equal(queried, false);
  pendingRender();
  assert.equal(queried, true);
  assert.equal(callbackArg, null);

  let failErr = null;
  component.canvasToTempFilePath({ fail(err) { failErr = err; } });
  assert.match(failErr.errMsg, /canvas node not found/);
});
