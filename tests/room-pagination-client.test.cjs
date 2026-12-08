const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { createRequire } = require('node:module');
const { resolve } = require('node:path');
const { runInNewContext } = require('node:vm');

const pagePath = resolve(__dirname, '../packages/miniprogram/pages/room/index.js');
const pageSource = readFileSync(pagePath, 'utf8').replace(/^import \* as echarts .*$/m, '');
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
    Page(value) { page = value; }, getApp: () => app, wx: { showToast() {} },
    require: createRequire(pagePath), setTimeout, clearTimeout, setInterval, clearInterval, console
  }, { filename: pagePath });
  page.setData = (changes, done) => { Object.assign(page.data, changes); done?.(); };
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
