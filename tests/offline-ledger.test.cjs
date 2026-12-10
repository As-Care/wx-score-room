const test = require('node:test');
const assert = require('node:assert/strict');
const {
  createLedger, createLedgerFromHistoryRecord, resetScores, loadLedger, saveLedger, recordTransfer, undoEntry, undoLast,
  addPlayer, renamePlayer, removePlayer, getLedgerView, loadOfflineHistory, archiveLedger,
  deleteOfflineHistoryRecord, formatOfflineBillText
} = require('../packages/miniprogram/utils/offlineLedger');

function memoryStorage(initial = '') {
  const map = new Map();
  if (typeof initial === 'object' && initial !== null && initial.__multi) {
    for (const [k, v] of Object.entries(initial.values)) map.set(k, v);
  } else {
    map.set('offlineScoreLedger', initial);
  }
  return {
    getStorageSync(key = 'offlineScoreLedger') { return map.has(key) ? structuredClone(map.get(key)) : ''; },
    setStorageSync(key, value) { map.set(key, structuredClone(value)); }
  };
}

test('离线记分、重开和连续撤销都使用相同的整数流水', () => {
  const local = memoryStorage();
  assert.equal(loadLedger(local), null);
  const fresh = createLedger(['甲', '乙', '丙']);
  const first = recordTransfer(fresh, 1, 2, '0.1');
  const second = recordTransfer(first, 1, 2, '.20');
  const third = recordTransfer(second, 2, 3, '0.30');
  saveLedger(third, local);
  const restored = loadLedger(local);
  assert.deepEqual(restored, third);
  const view = getLedgerView(restored);
  assert.deepEqual(view.players.map(p => p.score), [-0.30, 0, 0.30]);
  assert.deepEqual(view.entries.map(e => e.id), [3, 2, 1]);
  assert.deepEqual(view.settlement, [{ from: '甲', to: '丙', amount: 0.3 }]);
  assert.deepEqual(undoLast(restored), second);
  assert.deepEqual(undoLast(undoLast(restored)), first);
  assert.deepEqual(undoLast(first), fresh);
  assert.deepEqual(getLedgerView(fresh).settlement, []);
  assert.throws(() => undoLast(fresh), /撤销/);

  // 支持撤销中间任意一笔，保留单调递增 id 且重算余额与结算
  const withoutMiddle = undoEntry(restored, 2);
  assert.deepEqual(withoutMiddle.entries.map(e => e.id), [1, 3]);
  const afterMiddleUndo = recordTransfer(withoutMiddle, 3, 1, '0.10');
  assert.deepEqual(afterMiddleUndo.entries.map(e => e.id), [1, 3, 4]);
  saveLedger(afterMiddleUndo, local);
  assert.deepEqual(loadLedger(local), afterMiddleUndo);
  const middleView = getLedgerView(afterMiddleUndo);
  assert.deepEqual(middleView.players.map(p => p.score), [0, -0.20, 0.20]);
  assert.deepEqual(middleView.settlement, [{ from: '乙', to: '丙', amount: 0.2 }]);
  assert.throws(() => undoEntry(afterMiddleUndo, 2), /找不到/);
});

test('改名或添加牌友后保留流水的参与人，名称可与线上茶水金库同名', () => {
  const played = recordTransfer(createLedger(), 2, 1, '12.25');
  const renamed = renamePlayer(played, 1, ' 茶水金库 ');
  const added = addPlayer(renamed, '丙');
  const view = getLedgerView(added);
  assert.deepEqual(view.players, [
    { id: 1, name: '茶水金库', score: 12.25 }, { id: 2, name: '玩家2', score: -12.25 },
    { id: 3, name: '丙', score: 0 }
  ]);
  assert.equal(view.entries[0].to, '茶水金库');
  assert.deepEqual(view.settlement, [{ from: '玩家2', to: '茶水金库', amount: 12.25 }]);
  assert.throws(() => renamePlayer(added, 2, '茶水金库'), /同名/);
  assert.throws(() => renamePlayer(added, 99, '丁'), /找不到/);
  assert.throws(() => addPlayer(added, ' '), /玩家名/);
  assert.throws(() => createLedger(['甲']), /两位/);
  assert.throws(() => createLedger(['甲', '甲']), /同名/);
  assert.throws(() => addPlayer(added, '名'.repeat(17)), /16/);

  // 删除无流水玩家（含中间座位），保留其余玩家 id 与流水，再添人单调递增 id
  const local = memoryStorage();
  const withMiddleIdle = recordTransfer(createLedger(['甲', '乙', '丙']), 1, 3, '5');
  const removedMiddle = removePlayer(withMiddleIdle, 2);
  assert.deepEqual(removedMiddle.players, [{ id: 1, name: '甲' }, { id: 3, name: '丙' }]);
  const addedAfterRemove = addPlayer(removedMiddle, '丁');
  assert.deepEqual(addedAfterRemove.players.map(p => p.id), [1, 3, 4]);
  saveLedger(addedAfterRemove, local);
  assert.deepEqual(loadLedger(local), addedAfterRemove);
  assert.throws(() => removePlayer(withMiddleIdle, 1), /已有记分/);
  assert.throws(() => removePlayer(removedMiddle, 3), /至少需要保留两位/);
  assert.throws(() => removePlayer(addedAfterRemove, 99), /找不到/);
});

test('非法金额、未知玩家和给自己记分均被拒绝', () => {
  const ledger = createLedger();
  for (const amount of ['', 0, -10, null, true, {}, Infinity, NaN, '3分', '1e2', 0.001, 1_000_000.01]) {
    assert.throws(() => recordTransfer(ledger, 1, 2, amount));
  }
  assert.throws(() => recordTransfer(ledger, 1, 1, 1), /相同/);
  assert.throws(() => recordTransfer(ledger, 1, 3, 1), /两位/);
  assert.equal(getLedgerView(recordTransfer(ledger, 1, 2, 1_000_000)).entries[0].amount, 1_000_000);
  assert.deepEqual(ledger.entries, []);
});

test('存储读取错误、未来版本和损坏数据不会被清空或覆盖', () => {
  const good = recordTransfer(createLedger(), 1, 2, 5);
  const entry = good.entries[0];
  const invalid = [
    { ...good, version: 2 }, null, 'not a ledger', { ...good, entries: [{}] },
    { ...good, entries: [{ ...entry, fromId: 0 }] }, { ...good, entries: [{ ...entry, cents: 1.2 }] },
    { ...good, entries: [{ ...entry, createdAt: Number.MAX_SAFE_INTEGER }] },
    { ...good, entries: [entry, { ...entry }] },
    { ...good, entries: [{ ...entry, id: 2 }, { ...entry, id: 1 }] },
    { ...good, players: [good.players[0], good.players[0]] }
  ];
  const storageError = { code: 'OFFLINE_STORAGE' };
  for (const value of invalid) {
    const storage = memoryStorage(value);
    assert.throws(() => loadLedger(storage), storageError);
    assert.throws(() => saveLedger(createLedger(), storage), storageError);
    assert.deepEqual(storage.getStorageSync(), value);
  }
  const brokenRead = {
    getStorageSync() { throw new Error('read failure'); },
    setStorageSync() { assert.fail('不能覆盖读取失败的记录'); }
  };
  assert.throws(() => loadLedger(brokenRead), storageError);
  assert.throws(() => saveLedger(good, brokenRead), storageError);
});

test('写入失败后可以从原账本重试同一笔', () => {
  const storage = memoryStorage();
  saveLedger(createLedger(), storage);
  const original = loadLedger(storage);
  const pending = recordTransfer(original, 2, 1, 9);
  assert.throws(() => saveLedger(pending, {
    getStorageSync: storage.getStorageSync,
    setStorageSync() { throw new Error('storage full'); }
  }), { code: 'OFFLINE_STORAGE' });
  assert.deepEqual(loadLedger(storage), original);
  saveLedger(pending, storage);
  assert.equal(getLedgerView(loadLedger(storage)).entries.length, 1);
});

test('清分重开保留玩家，结算归档写入离线战绩并支持复制与删除', () => {
  const storage = memoryStorage();
  const game = recordTransfer(recordTransfer(createLedger(['甲', '乙', '丙']), 1, 2, '10.5'), 2, 3, '4');
  saveLedger(game, storage);

  const kept = resetScores(game);
  assert.deepEqual(kept.players, game.players);
  assert.deepEqual(kept.entries, []);

  assert.throws(() => archiveLedger(kept, storage), /暂无记分记录/);

  const settledAt = Date.UTC(2026, 11, 10, 3, 30, 0);
  const { record, nextLedger } = archiveLedger(game, storage, settledAt);
  assert.deepEqual(nextLedger.players, game.players);
  assert.deepEqual(nextLedger.entries, []);
  assert.deepEqual(loadLedger(storage), nextLedger);
  assert.equal(record.entryCount, 2);
  assert.deepEqual(record.players.map(p => [p.name, p.score]), [['乙', 6.5], ['丙', 4], ['甲', -10.5]]);
  assert.deepEqual(record.settlement, [
    { from: '甲', to: '乙', amount: 6.5 },
    { from: '甲', to: '丙', amount: 4 }
  ]);

  const history = loadOfflineHistory(storage);
  assert.equal(history.length, 1);
  assert.equal(history[0].id, record.id);

  // 按原座位 id 顺序恢复玩家，不随上局输赢名次乱序
  const replayed = createLedgerFromHistoryRecord(record);
  assert.deepEqual(replayed.players.map(p => p.name), ['甲', '乙', '丙']);
  assert.deepEqual(replayed.entries, []);

  const billText = formatOfflineBillText(record, '2026-12-10 11:30');
  assert.match(billText, /最终积分榜/);
  assert.match(billText, /乙：\+6\.5 分/);
  assert.match(billText, /甲 → 乙：6\.5 分/);
  assert.doesNotMatch(billText, /金额|现金|赌资|元/);

  const remaining = deleteOfflineHistoryRecord(record.id, storage);
  assert.deepEqual(remaining, []);
  assert.deepEqual(loadOfflineHistory(storage), []);
  assert.throws(() => deleteOfflineHistoryRecord(record.id, storage), /找不到/);
});

test('离线战绩损坏不会被覆盖，结算重置失败时会回滚已写入的战绩', () => {
  const brokenHistory = memoryStorage({
    __multi: true,
    values: { offlineScoreLedger: '', offlineScoreHistory: { version: 99, records: [] } }
  });
  assert.throws(() => loadOfflineHistory(brokenHistory), { code: 'OFFLINE_STORAGE' });
  const game = recordTransfer(createLedger(), 1, 2, 8);
  assert.throws(() => archiveLedger(game, brokenHistory), { code: 'OFFLINE_STORAGE' });
  assert.deepEqual(brokenHistory.getStorageSync('offlineScoreHistory'), { version: 99, records: [] });

  const storage = memoryStorage();
  saveLedger(game, storage);
  const flakyStorage = {
    getStorageSync: key => storage.getStorageSync(key),
    setStorageSync(key, value) {
      if (key === 'offlineScoreLedger') throw new Error('disk full');
      storage.setStorageSync(key, value);
    }
  };
  assert.throws(() => archiveLedger(game, flakyStorage), { code: 'OFFLINE_STORAGE' });
  assert.deepEqual(loadOfflineHistory(storage), []);
  assert.deepEqual(loadLedger(storage), game);
});
