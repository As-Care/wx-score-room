const app = getApp();
const {
  loadLedger, saveLedger, createLedger, resetScores, addPlayer, renamePlayer, removePlayer,
  recordTransfer, undoEntry, getLedgerView, archiveLedger, formatOfflineBillText
} = require('../../utils/offlineLedger');
const { formatLocalTime } = require('../../utils/format');

const PAGE_SIZE = 30;

Page({
  data: {
    statusBarHeight: 20, navBarHeight: 44, navRightInset: 106, theme: 'light',
    ready: false, readError: '', players: [], fromIndex: 0, toIndex: 1,
    pickerRole: '',
    editingName: false, editingId: null, draftName: '', canDeleteEditing: false, deleteDisabledTip: '',
    amount: '', quickScores: ['5', '10', '20', '40', '80', '160', '240', '480'],
    settlement: [], entries: [], entryCount: 0, historyPage: 0, historyPages: 0,
    settledSummary: null
  },

  onLoad() {
    this.readBook();
  },

  onShow() {
    const theme = app.globalData.theme || 'light';
    app.applySystemTheme(theme);
    this.setData({ ...app.getNavigationLayout(), theme });
    this.syncBookIfChanged();
  },

  syncBookIfChanged() {
    try {
      const stored = loadLedger(wx);
      if (!stored) return;
      if (!this._book || JSON.stringify(stored) !== JSON.stringify(this._book)) {
        this.showBook(stored, {
          amount: '', editingName: false, editingId: null, draftName: '',
          pickerRole: '', settledSummary: null, fromIndex: 0, toIndex: 1
        });
      }
    } catch (error) {
      this.setData({ ready: false, readError: error.message });
    }
  },

  onResize() {
    this.setData(app.getNavigationLayout());
  },

  onToggleTheme() {
    this.setData({ theme: app.toggleTheme() });
  },

  goBack() {
    wx.navigateBack({ fail: () => wx.reLaunch({ url: '/pages/index/index' }) });
  },

  readBook() {
    try {
      this.showBook(loadLedger(wx) || createLedger());
    } catch (error) {
      this.setData({ ready: false, readError: error.message });
    }
  },

  showBook(book, extra = {}, keepPage = false) {
    const view = getLedgerView(book);
    this._book = book;
    this._entries = view.entries;
    // 整个积分板按最长分值定字号，便于横向比较。
    const scoreLength = view.players.reduce((longest, player) => {
      const length = String(player.score).length + (player.score > 0 ? 1 : 0);
      return Math.max(longest, length);
    }, 0);
    let scoreSize = '';
    if (scoreLength > 9) scoreSize = 'score-small';
    else if (scoreLength > 6) scoreSize = 'score-compact';
    const historyPages = Math.ceil(view.entries.length / PAGE_SIZE);
    const page = keepPage && historyPages > 0 ? Math.min(this.data.historyPage, historyPages - 1) : 0;
    const nextEditingId = extra.editingId !== undefined ? extra.editingId : this.data.editingId;
    const nextEditingName = extra.editingName !== undefined ? extra.editingName : this.data.editingName;
    const deleteState = nextEditingName && nextEditingId !== null
      ? this.getDeletePlayerState(nextEditingId, view.players, view.entries)
      : { canDeleteEditing: false, deleteDisabledTip: '' };
    this.setData({
      ready: true, readError: '', players: view.players, scoreSize,
      settlement: view.settlement.map(row => ({ ...row, key: JSON.stringify([row.from, row.to]) })),
      entryCount: view.entries.length, historyPages,
      ...this.historyData(page), ...deleteState, ...extra
    });
  },

  getDeletePlayerState(id, players = this.data.players, entries = this._entries || []) {
    const hasEntries = entries.some(item => item.fromId === id || item.toId === id);
    if (hasEntries) return { canDeleteEditing: false, deleteDisabledTip: '已有记分，不可删除' };
    if (players.length <= 2) return { canDeleteEditing: false, deleteDisabledTip: '至少保留 2 位玩家' };
    return { canDeleteEditing: true, deleteDisabledTip: '' };
  },

  historyData(page) {
    const start = page * PAGE_SIZE;
    const entries = this._entries.slice(start, start + PAGE_SIZE).map(entry => ({
      ...entry, time: formatLocalTime(new Date(entry.createdAt).toISOString())
    }));
    return { historyPage: page, entries };
  },

  changePage(e) {
    const page = this.data.historyPage + Number(e.currentTarget.dataset.step);
    if (page >= 0 && page < this.data.historyPages) this.setData(this.historyData(page));
  },

  saveChange(change, extra, keepPage = false) {
    if (!this.data.ready) return;
    try {
      const next = change(this._book);
      saveLedger(next, wx);
      const extraData = typeof extra === 'function' ? extra(next) : extra;
      this.showBook(next, extraData, keepPage);
    } catch (error) {
      wx.showModal({
        title: error.code === 'OFFLINE_STORAGE' ? '未能保存' : '请检查输入',
        content: error.message, showCancel: false, confirmText: '知道了'
      });
    }
  },

  editName(e) {
    const id = Number(e.currentTarget.dataset.id);
    const player = this.data.players.find(item => item.id === id);
    const deleteState = player
      ? this.getDeletePlayerState(id)
      : { canDeleteEditing: false, deleteDisabledTip: '' };
    this.setData({
      editingName: true,
      editingId: player ? id : null,
      draftName: player ? player.name : '',
      ...deleteState
    });
  },

  onNameInput(e) {
    this.setData({ draftName: e.detail.value });
  },

  cancelName() {
    this.setData({ editingName: false, editingId: null, draftName: '', canDeleteEditing: false, deleteDisabledTip: '' });
  },

  saveName() {
    if (!this.data.editingName) return;
    const { editingId, draftName } = this.data;
    this.saveChange(book => editingId === null ? addPlayer(book, draftName) : renamePlayer(book, editingId, draftName),
      { editingName: false, editingId: null, draftName: '', canDeleteEditing: false, deleteDisabledTip: '' }, true);
  },

  deleteEditingPlayer() {
    const { editingId, canDeleteEditing, players, fromIndex, toIndex } = this.data;
    if (editingId === null || !canDeleteEditing) return;
    const target = players.find(item => item.id === editingId);
    if (!target) return;
    const prevFromId = players[fromIndex]?.id;
    const prevToId = players[toIndex]?.id;
    this.confirmAction({
      title: '删除玩家？',
      content: `将移除「${target.name}」（当前无记分记录）。`,
      confirmText: '删除',
      confirmColor: '#c33e43'
    }, () => this.saveChange(
      book => removePlayer(book, editingId),
      next => {
        let nextFromIndex = next.players.findIndex(item => item.id === prevFromId);
        let nextToIndex = next.players.findIndex(item => item.id === prevToId);
        if (nextFromIndex === -1) nextFromIndex = nextToIndex === 0 ? 1 : 0;
        if (nextToIndex === -1 || nextToIndex === nextFromIndex) {
          nextToIndex = nextFromIndex === 0 ? 1 : 0;
        }
        return {
          editingName: false, editingId: null, draftName: '',
          canDeleteEditing: false, deleteDisabledTip: '',
          fromIndex: nextFromIndex, toIndex: nextToIndex
        };
      },
      true
    ));
  },

  openPlayerPicker(e) {
    const role = e.currentTarget.dataset.role;
    if (role !== 'from' && role !== 'to') return;
    this.setData({ pickerRole: role });
  },

  selectPlayerTag(e) {
    const index = Number(e.currentTarget.dataset.index);
    const { pickerRole, players, fromIndex, toIndex } = this.data;
    if (!pickerRole || !players[index]) return;
    const isFrom = pickerRole === 'from';
    const changes = index === (isFrom ? toIndex : fromIndex)
      ? { fromIndex: toIndex, toIndex: fromIndex }
      : { [isFrom ? 'fromIndex' : 'toIndex']: index };
    this.setData({ ...changes, pickerRole: '' });
  },

  closePlayerPicker() {
    this.setData({ pickerRole: '' });
  },

  swapPlayers() {
    const { fromIndex, toIndex } = this.data;
    this.setData({ fromIndex: toIndex, toIndex: fromIndex });
  },

  onAmountInput(e) {
    this.setData({ amount: e.detail.value });
  },

  selectQuickScore(e) {
    const val = e.currentTarget.dataset.val;
    if (val !== undefined && val !== null) {
      this.setData({ amount: String(val) });
    }
  },

  record() {
    const { players, fromIndex, toIndex, amount } = this.data;
    if (!amount) return;
    this.saveChange(book => recordTransfer(book, players[fromIndex].id, players[toIndex].id, amount), { amount: '' });
  },

  confirmAction(options, action) {
    if (this._confirming) return;
    this._confirming = true;
    wx.showModal({
      ...options,
      success: result => { if (result.confirm) action(); },
      complete: () => { this._confirming = false; }
    });
  },

  undo(e) {
    const id = Number(e?.currentTarget?.dataset?.id);
    const entry = Number.isInteger(id)
      ? this._entries.find(item => item.id === id)
      : this._entries[0];
    if (!entry) return;
    this.confirmAction({
      title: '撤销这笔记录？',
      content: `${entry.from} → ${entry.to}，${entry.amount} 分。撤销后会恢复双方积分。`,
      confirmText: '撤销',
      confirmColor: '#c33e43'
    }, () => this.saveChange(book => undoEntry(book, entry.id), undefined, true));
  },

  resetKeepPlayers() {
    if (!this.data.ready) return;
    this.confirmAction({
      title: '清分重新开局？',
      content: `保留当前 ${this.data.players.length} 位玩家，所有积分和记分流水将被清零（不存入离线战绩）。`,
      confirmText: '清分重开'
    }, () => this.saveChange(resetScores, { amount: '' }));
  },

  newBook() {
    if (!this.data.ready) return;
    this.confirmAction({
      title: '清空玩家重新开局？',
      content: '当前玩家名单和记分流水都会被清空，恢复为默认两位玩家（不存入离线战绩）。',
      confirmText: '清空重开',
      confirmColor: '#c33e43'
    }, () => this.saveChange(() => createLedger(), {
      amount: '', editingName: false, editingId: null, draftName: '', fromIndex: 0, toIndex: 1
    }));
  },

  settleBook() {
    if (!this.data.ready || !this._entries.length) return;
    this.confirmAction({
      title: '结算并保存本局？',
      content: `本局共 ${this._entries.length} 笔记录，结算后将存入「离线战绩」，并保留当前玩家、积分清零方便继续下一局。`,
      confirmText: '结算存档'
    }, () => {
      try {
        const { record, nextLedger } = archiveLedger(this._book, wx);
        const settledTime = formatLocalTime(new Date(record.settledAt).toISOString());
        this.showBook(nextLedger, {
          amount: '',
          settledSummary: {
            ...record,
            settledTime,
            settlement: record.settlement.map(row => ({ ...row, key: JSON.stringify([row.from, row.to]) }))
          }
        });
      } catch (error) {
        wx.showModal({
          title: error.code === 'OFFLINE_STORAGE' ? '未能保存' : '无法结算',
          content: error.message,
          showCancel: false,
          confirmText: '知道了'
        });
      }
    });
  },

  closeSettledSummary() {
    this.setData({ settledSummary: null });
  },

  copySettledBill() {
    const summary = this.data.settledSummary;
    if (!summary) return;
    wx.setClipboardData({
      data: formatOfflineBillText(summary, summary.settledTime),
      success: () => {
        wx.showToast({ title: '已复制结算单', icon: 'success' });
      }
    });
  },

  goToOfflineHistory() {
    this.setData({ settledSummary: null });
    const pages = typeof getCurrentPages === 'function' ? getCurrentPages() : [];
    if (pages[pages.length - 2]?.route === 'pages/offline-history/index') {
      wx.navigateBack();
      return;
    }
    wx.navigateTo({ url: '/pages/offline-history/index' });
  }
});
