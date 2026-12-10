const app = getApp();
const {
  loadLedger, saveLedger, createLedgerFromHistoryRecord,
  loadOfflineHistory, deleteOfflineHistoryRecord, formatOfflineBillText
} = require('../../utils/offlineLedger');
const { formatLocalTime } = require('../../utils/format');

Page({
  data: {
    statusBarHeight: 20,
    navBarHeight: 44,
    navRightInset: 106,
    theme: 'light',
    ready: false,
    readError: '',
    records: [],
    totalEntries: 0,
    detailRecord: null
  },

  onLoad() {
    this._skipFirstShow = true;
    this.readHistory();
  },

  onShow() {
    const theme = app.globalData.theme || 'light';
    app.applySystemTheme(theme);
    this.setData({ ...app.getNavigationLayout(), theme });
    if (this._skipFirstShow) {
      this._skipFirstShow = false;
      return;
    }
    this.readHistory();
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

  goToOfflineLedger() {
    const pages = typeof getCurrentPages === 'function' ? getCurrentPages() : [];
    if (pages[pages.length - 2]?.route === 'pages/offline/index') {
      wx.navigateBack();
      return;
    }
    wx.navigateTo({ url: '/pages/offline/index' });
  },

  readHistory() {
    try {
      const raw = loadOfflineHistory(wx);
      this.showRecords(raw);
    } catch (error) {
      this.setData({ ready: false, readError: error.message, records: [], totalEntries: 0, detailRecord: null });
    }
  },

  showRecords(rawRecords) {
    const records = rawRecords.map(record => {
      const settledTime = formatLocalTime(new Date(record.settledAt).toISOString());
      const settlement = record.settlement.map(row => ({ ...row, key: JSON.stringify([row.from, row.to]) }));
      const entries = record.entries.map(entry => ({
        ...entry,
        time: formatLocalTime(new Date(entry.createdAt).toISOString())
      }));
      return {
        ...record,
        settledTime,
        settlement,
        previewSettlement: settlement.slice(0, 2),
        extraSettlementCount: Math.max(0, settlement.length - 2),
        entries
      };
    });
    const totalEntries = records.reduce((sum, item) => sum + item.entryCount, 0);
    const activeDetailId = this.data.detailRecord?.id;
    const detailRecord = activeDetailId ? (records.find(item => item.id === activeDetailId) || null) : null;
    this.setData({ ready: true, readError: '', records, totalEntries, detailRecord });
  },

  openDetail(e) {
    const id = e.currentTarget.dataset.id;
    const target = this.data.records.find(item => item.id === id);
    if (target) this.setData({ detailRecord: target });
  },

  closeDetail() {
    this.setData({ detailRecord: null });
  },

  copyBill(e) {
    const id = e?.currentTarget?.dataset?.id;
    const record = id ? this.data.records.find(item => item.id === id) : this.data.detailRecord;
    if (!record) return;
    wx.setClipboardData({
      data: formatOfflineBillText(record, record.settledTime),
      success: () => {
        wx.showToast({ title: '已复制结算单', icon: 'success' });
      }
    });
  },

  replayWithPlayers(e) {
    if (this._confirming) return;
    const id = e?.currentTarget?.dataset?.id || this.data.detailRecord?.id;
    const record = this.data.records.find(item => item.id === id);
    if (!record) return;

    let nextLedger;
    let currentLedger;
    try {
      nextLedger = createLedgerFromHistoryRecord(record);
      currentLedger = loadLedger(wx);
    } catch (error) {
      wx.showModal({
        title: '无法开新局',
        content: error.message,
        showCancel: false,
        confirmText: '知道了'
      });
      return;
    }

    const applyAndOpen = () => {
      try {
        saveLedger(nextLedger, wx);
        this.setData({ detailRecord: null });
        this.goToOfflineLedger();
      } catch (error) {
        wx.showModal({
          title: '未能保存',
          content: error.message,
          showCancel: false,
          confirmText: '知道了'
        });
      }
    };

    if (currentLedger && currentLedger.entries.length > 0) {
      this._confirming = true;
      wx.showModal({
        title: '覆盖当前未结算对局？',
        content: `离线记分本中还有 ${currentLedger.entries.length} 笔未结算记录，使用这 ${nextLedger.players.length} 位玩家开新局会清空原局未结算流水。`,
        confirmText: '覆盖开新局',
        confirmColor: '#c33e43',
        success: result => {
          if (result.confirm) applyAndOpen();
        },
        complete: () => {
          this._confirming = false;
        }
      });
      return;
    }

    applyAndOpen();
  },

  deleteRecord(e) {
    if (this._confirming) return;
    const id = e?.currentTarget?.dataset?.id || this.data.detailRecord?.id;
    const record = this.data.records.find(item => item.id === id);
    if (!record) return;
    this._confirming = true;
    wx.showModal({
      title: '删除这条离线战绩？',
      content: `${record.settledTime}（${record.players.length} 人 · ${record.entryCount} 笔），删除后无法恢复。`,
      confirmText: '删除',
      confirmColor: '#c33e43',
      success: result => {
        if (!result.confirm) return;
        try {
          const next = deleteOfflineHistoryRecord(record.id, wx);
          this.showRecords(next);
          wx.showToast({ title: '已删除', icon: 'success' });
        } catch (error) {
          wx.showModal({
            title: '未能删除',
            content: error.message,
            showCancel: false,
            confirmText: '知道了'
          });
        }
      },
      complete: () => {
        this._confirming = false;
      }
    });
  }
});
