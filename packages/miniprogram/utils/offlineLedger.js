const { calculateSettleSchemes } = require('./settle');

const STORAGE_KEY = 'offlineScoreLedger';
const HISTORY_STORAGE_KEY = 'offlineScoreHistory';
const MAX_HISTORY_RECORDS = 100;
const MAX_CENTS = 1_000_000 * 100;

function playerName(value, others) {
  const name = typeof value === 'string' ? value.trim() : '';
  if (!name) throw new Error('请输入玩家名');
  if (name.length > 16) throw new Error('玩家名最多 16 个字符');
  if (others.some(player => player.name === name)) throw new Error('已有同名玩家，请换个名字');
  return name;
}

function createLedger(names = ['玩家1', '玩家2']) {
  if (!Array.isArray(names) || names.length < 2) throw new Error('至少需要两位玩家');
  const players = [];
  for (const name of names) {
    players.push({ id: players.length + 1, name: playerName(name, players) });
  }
  return { version: 1, players, entries: [] };
}

function addPlayer(ledger, name) {
  const lastId = ledger.players.length ? ledger.players[ledger.players.length - 1].id : 0;
  const player = { id: lastId + 1, name: playerName(name, ledger.players) };
  return { ...ledger, players: [...ledger.players, player] };
}

function renamePlayer(ledger, id, name) {
  if (!ledger.players.some(player => player.id === id)) throw new Error('找不到这位玩家');
  const newName = playerName(name, ledger.players.filter(player => player.id !== id));
  return { ...ledger, players: ledger.players.map(player => player.id === id ? { id, name: newName } : player) };
}

function removePlayer(ledger, id) {
  if (!ledger.players.some(player => player.id === id)) throw new Error('找不到这位玩家');
  if (ledger.players.length <= 2) throw new Error('至少需要保留两位玩家');
  if (ledger.entries.some(entry => entry.fromId === id || entry.toId === id)) {
    throw new Error('该玩家已有记分记录，不能删除');
  }
  return { ...ledger, players: ledger.players.filter(player => player.id !== id) };
}

function recordTransfer(ledger, fromId, toId, amount) {
  if (!ledger.players.some(player => player.id === fromId) || !ledger.players.some(player => player.id === toId)) {
    throw new Error('请选择参与记分的两位玩家');
  }
  if (fromId === toId) throw new Error('加分和减分玩家不能相同');
  const raw = typeof amount === 'number' || typeof amount === 'string' ? String(amount).trim() : '';
  if (!/^(?:\d+(?:\.\d{0,2})?|\.\d{1,2})$/.test(raw)) throw new Error('请输入正分值，最多两位小数');
  const cents = Math.round(Number(raw) * 100);
  if (cents < 1 || cents > MAX_CENTS) throw new Error('每笔分值须在 0.01 至 1000000 之间');
  const lastId = ledger.entries.length ? ledger.entries[ledger.entries.length - 1].id : 0;
  const entry = { id: lastId + 1, fromId, toId, cents, createdAt: Date.now() };
  return { ...ledger, entries: [...ledger.entries, entry] };
}

function undoEntry(ledger, id) {
  const index = ledger.entries.findIndex(entry => entry.id === id);
  if (index === -1) throw new Error('找不到要撤销的记录');
  return {
    ...ledger,
    entries: [...ledger.entries.slice(0, index), ...ledger.entries.slice(index + 1)]
  };
}

function undoLast(ledger) {
  if (!ledger.entries.length) throw new Error('还没有可以撤销的记录');
  return undoEntry(ledger, ledger.entries[ledger.entries.length - 1].id);
}

function resetScores(ledger) {
  checkStoredLedger(ledger);
  return {
    version: 1,
    players: ledger.players.map(player => ({ id: player.id, name: player.name })),
    entries: []
  };
}

function createLedgerFromHistoryRecord(record) {
  if (!record || !Array.isArray(record.players) || record.players.length < 2) {
    throw new Error('该战绩的玩家信息不完整');
  }
  const ordered = [...record.players].sort((a, b) => a.id - b.id);
  return createLedger(ordered.map(player => player.name));
}

function getLedgerView(ledger) {
  // 以流水作为余额的唯一来源。重开或撤销时均按整分重算，避免两份余额失去同步。
  const names = new Map(ledger.players.map(player => [player.id, player.name]));
  const balances = new Map(ledger.players.map(player => [player.id, 0]));
  const entries = ledger.entries.map(({ id, fromId, toId, cents, createdAt }) => {
    balances.set(fromId, balances.get(fromId) - cents);
    balances.set(toId, balances.get(toId) + cents);
    return { id, fromId, toId, from: names.get(fromId), to: names.get(toId), amount: cents / 100, createdAt };
  }).reverse();
  const players = ledger.players.map(player => ({ ...player, score: balances.get(player.id) / 100 }));
  const settlement = calculateSettleSchemes(players.map(player => ({
    user_id: player.id, nickname: player.name, score: player.score
  })), 0);
  return { players, entries, settlement };
}

function storageError(message) {
  const error = new Error(message);
  error.code = 'OFFLINE_STORAGE';
  return error;
}

function checkStoredLedger(ledger) {
  const invalid = () => storageError('记分本格式异常或版本不兼容，原记录已保留');
  if (ledger?.version !== 1 || !Array.isArray(ledger.players) || ledger.players.length < 2 ||
      !Array.isArray(ledger.entries)) throw invalid();

  const names = new Set();
  const playerIds = new Set();
  let prevPlayerId = 0;
  for (const player of ledger.players) {
    if (!Number.isSafeInteger(player?.id) || player.id <= prevPlayerId || typeof player.name !== 'string' || !player.name ||
        player.name !== player.name.trim() || player.name.length > 16 || names.has(player.name)) throw invalid();
    prevPlayerId = player.id;
    playerIds.add(player.id);
    names.add(player.name);
  }
  const validPlayer = id => playerIds.has(id);
  let prevEntryId = 0;
  for (const entry of ledger.entries) {
    if (!Number.isSafeInteger(entry?.id) || entry.id <= prevEntryId || !validPlayer(entry.fromId) || !validPlayer(entry.toId) || entry.fromId === entry.toId ||
        !Number.isInteger(entry.cents) || entry.cents < 1 || entry.cents > MAX_CENTS ||
        !Number.isSafeInteger(entry.createdAt) || entry.createdAt < 0 ||
        !Number.isFinite(new Date(entry.createdAt).getTime())) throw invalid();
    prevEntryId = entry.id;
  }
  return ledger;
}

function loadLedger(storage = wx) {
  let stored;
  try {
    stored = storage.getStorageSync(STORAGE_KEY);
  } catch {
    throw storageError('读取本机记分本失败，请重试');
  }
  // 微信在键不存在时返回空字符串。
  if (stored === '' || stored === undefined) return null;
  return checkStoredLedger(stored);
}

function saveLedger(ledger, storage = wx) {
  checkStoredLedger(ledger);
  // 防止读取失败或来自较新版本的账本被默认的新账本覆盖。
  loadLedger(storage);
  try {
    storage.setStorageSync(STORAGE_KEY, ledger);
  } catch {
    throw storageError('记分本保存失败，请检查本机存储空间后重试');
  }
  return ledger;
}

function isValidTimestamp(value) {
  return Number.isSafeInteger(value) && value >= 0 && Number.isFinite(new Date(value).getTime());
}

function checkStoredHistory(history) {
  const invalid = () => storageError('离线战绩格式异常或版本不兼容，原记录已保留');
  if (history?.version !== 1 || !Array.isArray(history.records)) throw invalid();
  const ids = new Set();
  for (const record of history.records) {
    if (!record || typeof record.id !== 'string' || !record.id || ids.has(record.id) ||
        !isValidTimestamp(record.settledAt) || !Array.isArray(record.players) || record.players.length < 2 ||
        !Array.isArray(record.settlement) || !Array.isArray(record.entries) ||
        !Number.isInteger(record.entryCount) || record.entryCount !== record.entries.length) {
      throw invalid();
    }
    ids.add(record.id);
    for (const player of record.players) {
      if (!Number.isInteger(player?.id) || typeof player.name !== 'string' || !player.name ||
          typeof player.score !== 'number' || !Number.isFinite(player.score)) {
        throw invalid();
      }
    }
    for (const row of record.settlement) {
      if (typeof row?.from !== 'string' || !row.from || typeof row.to !== 'string' || !row.to ||
          typeof row.amount !== 'number' || !Number.isFinite(row.amount) || row.amount <= 0) {
        throw invalid();
      }
    }
    for (const entry of record.entries) {
      if (!Number.isSafeInteger(entry?.id) || typeof entry.from !== 'string' || !entry.from ||
          typeof entry.to !== 'string' || !entry.to ||
          typeof entry.amount !== 'number' || !Number.isFinite(entry.amount) || entry.amount <= 0 ||
          !isValidTimestamp(entry.createdAt)) {
        throw invalid();
      }
    }
  }
  return history;
}

function loadOfflineHistory(storage = wx) {
  let stored;
  try {
    stored = storage.getStorageSync(HISTORY_STORAGE_KEY);
  } catch {
    throw storageError('读取本机离线战绩失败，请重试');
  }
  if (stored === '' || stored === undefined) return [];
  return checkStoredHistory(stored).records;
}

function saveOfflineHistory(records, storage = wx) {
  const payload = { version: 1, records };
  checkStoredHistory(payload);
  loadOfflineHistory(storage);
  try {
    storage.setStorageSync(HISTORY_STORAGE_KEY, payload);
  } catch {
    throw storageError('离线战绩保存失败，请检查本机存储空间后重试');
  }
  return records;
}

function createHistoryRecord(ledger, settledAt = Date.now()) {
  checkStoredLedger(ledger);
  if (!ledger.entries.length) throw new Error('暂无记分记录，无需结算');
  if (!isValidTimestamp(settledAt)) throw new Error('结算时间无效');
  const view = getLedgerView(ledger);
  const rankedPlayers = [...view.players].sort((a, b) => b.score - a.score || a.id - b.id);
  const id = `offline_${settledAt}_${Math.random().toString(36).slice(2, 8)}`;
  return {
    id,
    settledAt,
    entryCount: view.entries.length,
    players: rankedPlayers,
    settlement: view.settlement,
    entries: view.entries
  };
}

function archiveLedger(ledger, storage = wx, settledAt = Date.now()) {
  const record = createHistoryRecord(ledger, settledAt);
  const nextLedger = resetScores(ledger);
  // 先校验两边现有存储均正常，再写入，避免异常数据被覆盖。
  loadLedger(storage);
  const existing = loadOfflineHistory(storage);
  const nextHistory = [record, ...existing].slice(0, MAX_HISTORY_RECORDS);
  saveOfflineHistory(nextHistory, storage);
  try {
    storage.setStorageSync(STORAGE_KEY, nextLedger);
  } catch {
    try {
      storage.setStorageSync(HISTORY_STORAGE_KEY, { version: 1, records: existing });
    } catch {}
    throw storageError('结算后重置记分本失败，原记录已保留，请重试');
  }
  return { record, nextLedger };
}

function deleteOfflineHistoryRecord(recordId, storage = wx) {
  const existing = loadOfflineHistory(storage);
  const next = existing.filter(item => item.id !== recordId);
  if (next.length === existing.length) throw new Error('找不到这条离线战绩');
  return saveOfflineHistory(next, storage);
}

function formatOfflineBillText(record, timeText = '') {
  const lines = ['【离线记分本 · 本局结算单】'];
  if (timeText) lines.push(`结算时间：${timeText}`);
  lines.push(`总计记分：${record.entryCount} 笔`, '', '📊 最终积分榜：');
  record.players.forEach((player, index) => {
    const sign = player.score > 0 ? '+' : '';
    lines.push(`${index + 1}. ${player.name}：${sign}${player.score} 分`);
  });
  lines.push('', '🧾 极简对账方案：');
  if (!record.settlement.length) {
    lines.push('• 所有玩家积分已打平');
  } else {
    record.settlement.forEach(row => {
      lines.push(`• ${row.from} → ${row.to}：${row.amount} 分`);
    });
  }
  return lines.join('\n');
}

module.exports = {
  loadLedger, saveLedger, createLedger, createLedgerFromHistoryRecord, resetScores,
  addPlayer, renamePlayer, removePlayer,
  recordTransfer, undoEntry, undoLast, getLedgerView,
  loadOfflineHistory, saveOfflineHistory, createHistoryRecord, archiveLedger,
  deleteOfflineHistoryRecord, formatOfflineBillText
};
