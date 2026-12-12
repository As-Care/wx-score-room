const app = getApp();
const { sanitizeScore, formatTransactionsList, parseUtcTimestamp, formatDurationText } = require('../../utils/format');
// 使用顶层静态引用，确保微信编译器在过滤未使用文件时保留所有房间模块。
const createConnectionMethods = require('./connection');
const createBillsMethods = require('./bills');
const createMembersMethods = require('./members');
const createRemarksMethods = require('./remarks');
const createTeaMethods = require('./tea');
const createScoringMethods = require('./scoring');
const createSettlementMethods = require('./settlement');
const createTrendMethods = require('./trend');

Page({
  ...createConnectionMethods(app, wx),
  ...createBillsMethods(app),
  ...createMembersMethods(app, wx),
  ...createRemarksMethods(app, wx),
  ...createTeaMethods(app, wx),
  ...createScoringMethods(app, wx),
  ...createSettlementMethods(app, wx),
  ...createTrendMethods(app, wx),

  data: {
    statusBarHeight: 20,
    navBarHeight: 44,
    navRightInset: 106,
    theme: 'light',
    roomId: 0,
    roomCode: '',
    isOwner: false,
    roomInfo: {},
    players: [],
    localVersion: 0,

    // UI 显示控制
    showQRCode: false,
    qrCodeUrl: '',
    showTeaModal: false,
    showScoreModal: false,
    showSettleReport: false,
    showAddGuestModal: false,
    showRenameGuestModal: false,
    showRemarkModal: false,
    showMemberModal: false,

    // 虚拟牌友、好友备注与成员管理
    inputGuestNickname: '',
    renameGuestTarget: null,
    inputRenameGuestNickname: '',
    remarkTarget: null,
    inputRemarkValue: '',
    guestPlayers: [],
    myCanLeave: false,

    // 对局时长与手数统计
    validTxCount: 0,
    matchDurationText: '',

    // 账单筛选（总账单 / 个人账单 / 按指定玩家筛选）
    activeBillTab: 'total',
    filterPlayerId: 0,
    filterPlayerSummary: null,
    perspectiveUserId: 0,
    displayTransactions: [],
    billHasMore: false,
    billLoading: false,
    billLoadError: false,

    // 茶水参数设置输入
    inputTotalTea: '',
    inputPerTxTea: '',
    inputTeaMode: 0, // 0: 固定金额, 1: 百分比
    teaProgress: 0,

    // 记分参数
    selectedPlayer: null,
    isPureTea: false,
    scoreMode: 'pay_to_target', // 'pay_to_target' | 'guest_pay_out'
    myCurrentScore: 0,
    payers: [],
    selectedPayerId: 0,
    selectedPayerName: '',
    proxyRecipients: [],
    proxyRecipientId: null,
    proxyRecipientName: '',
    inputScore: '',
    pendingScoreText: '',
    deductTeaChecked: true,
    previewTeaDeducted: 0,
    previewActualReceive: 0,

    // 结算数据
    sortedPlayers: [],
    mvpPlayer: null,
    hasSettleRemarks: false,
    myUserId: 0,
    isRefreshing: false,
    hasViewedSettle: false,

    // 个人信息编辑数据
    avatarUrl: '',
    nickname: '',
    onlineUserIds: [],
    scoreFieldFocus: false,
    keyboardHeight: 0,
    isLoadingData: true,
    roomStatus: 0,
    lineColors: ['#ff6b6b', '#0b9b77', '#0096c7', '#f4a261', '#9b5de5', '#ff9f1c', '#4361ee', '#7209b7'],
    settleSchemes: [],
    selectedTeaRecipientId: null,
    isTrendExpanded: false,
    trendMounted: false,
    trendLoading: false,
    ec: {
      lazyLoad: true
    },
    wsStatusClass: 'grey',
    wsStatusText: '连接已休眠，点击屏幕或开始记分时自动激活'
  },

  socketTask: null,
  heartbeatTimer: null,
  reconnectTimer: null,
  dormancyTimer: null,
  durationTimer: null,
  isDormant: false,
  isPageVisible: false,
  _submitting: false,
  _kickedHandled: false,

  onLoad: function (options) {
    const theme = app.globalData.theme || 'light';
    app.applySystemTheme(theme);
    this.setData({
      theme,
      roomId: parseInt(options.room_id, 10) || 0,
      roomCode: options.room_code || '',
      isOwner: options.is_owner === 'true',
      roomStatus: parseInt(options.status, 10) || 0,
      qrCodeUrl: '',
      myUserId: app.globalData.userInfo ? app.globalData.userInfo.id : 0
    });
  },

  onResize: function () {
    this.setData(app.getNavigationLayout());
  },

  onShow: function () {
    const theme = app.globalData.theme || 'light';
    this.setData({ ...app.getNavigationLayout(), theme });
    app.applySystemTheme(theme);
    this.isPageVisible = true;
    this._refreshPendingScore();
    this.syncFriendRemarksIfNeeded();
    this.pollRoomData();
    this.startDurationTimer();
    if (this.data.roomStatus !== 1) {
      this.isDormant = false;
      this.connectWebSocket();
    }
  },

  onHide: function () {
    this.isPageVisible = false;
    this.stopDurationTimer();
    this.clearDormancyTimer();
    this.closeWebSocket();
  },

  onUnload: function () {
    this.isPageVisible = false;
    this._unloaded = true;
    this.chartInstance?.dispose();
    this.chartInstance = null;
    this._trend = null;
    this._billRequest = null;
    this.stopDurationTimer();
    this.clearDormancyTimer();
    this.closeWebSocket();
  },

  onToggleTheme: function () {
    const nextTheme = app.toggleTheme();
    this.setData({ theme: nextTheme }, () => {
      this.drawTrendChart();
    });
  },

  startDurationTimer: function () {
    this.stopDurationTimer();
    this.durationTimer = setInterval(() => {
      if (this.data.roomInfo && this.data.roomInfo.created_at && this.data.roomStatus !== 1) {
        this.setData({ matchDurationText: this._matchDuration(this.data.roomInfo) });
      }
    }, 60000);
  },

  stopDurationTimer: function () {
    if (this.durationTimer) {
      clearInterval(this.durationTimer);
      this.durationTimer = null;
    }
  },

  _matchDuration: function (room, lastValidAt) {
    const start = parseUtcTimestamp(room.created_at);
    if (!start) return '';
    const end = room.status === 1 ? Math.max(start, parseUtcTimestamp(lastValidAt) || start) : Date.now();
    return formatDurationText(start, end);
  },

  /**
   * 统一房间快照应用方法（供 WebSocket 推送、pollRoomData、forceRefreshData 共用）
   * 彻底消除重复代码，并保证局数标 (R1/R2) 与在线状态的一致性
   */
  applyRoomData: function (payload) {
    const room = payload.room;
    if (!room || this._unloaded || room.version < this.data.localVersion) return;

    let progress = 0;
    if (room.total_tea_money > 0) {
      progress = Math.min(100, Math.floor((room.accumulated_tea_money / room.total_tea_money) * 100));
    }

    const myId = app.globalData.userInfo ? app.globalData.userInfo.id : this.data.myUserId;

    const formattedRoom = {
      ...room,
      total_tea_money: sanitizeScore(room.total_tea_money),
      tea_money_per_tx: sanitizeScore(room.tea_money_per_tx),
      accumulated_tea_money: sanitizeScore(room.accumulated_tea_money)
    };

    const formattedPlayers = (payload.players || [])
      .map((p) => this._applyRemarkToPlayer(p))
      .sort((a, b) => {
        if (a.user_id === myId) return -1;
        if (b.user_id === myId) return 1;
        return 0;
      });

    // 若进行中房间推送的新成员列表已不包含当前用户，说明已被房主移出或已退出
    if (
      room.status === 0 &&
      myId > 0 &&
      formattedPlayers.length > 0 &&
      !formattedPlayers.some((p) => p.user_id === myId)
    ) {
      if (!this._kickedHandled) {
        this._kickedHandled = true;
        this.stopDurationTimer();
        this.clearDormancyTimer();
        this.closeWebSocket();
        wx.showModal({
          title: '提示',
          content: '您已被房主移出该房间',
          showCancel: false,
          success: () => {
            wx.reLaunch({ url: '/pages/index/index' });
          }
        });
      }
      return;
    }

    const guestPlayers = formattedPlayers.filter((p) => p.is_guest === 1);
    const myPlayer = formattedPlayers.find((p) => p.user_id === myId);
    const myCanLeave = Boolean(
      myPlayer && room.owner_id !== myId && room.status === 0 && myPlayer.has_tx === 0 && myPlayer.score === 0
    );

    const previousScope = this._billScope();
    const previousVersion = this._billSnapshot?.version;
    const snapshot = payload.bill_page ? {
      version: room.version, stats: payload.bill_stats,
      names: JSON.stringify(formattedPlayers.map(p => [p.user_id, p.nickname])),
      head: { rows: this._applyRemarksToTransactions(formatTransactionsList(payload.transactions)), cursor: payload.bill_page.next_cursor, version: room.version }
    } : this._legacyBillSnapshot(payload);
    this._billSnapshot = snapshot;
    const billView = this._billView(this.data.activeBillTab, this.data.filterPlayerId, formattedPlayers, myId, snapshot.stats);
    const nextData = {
      roomInfo: formattedRoom,
      roomCode: room.room_code || this.data.roomCode,
      players: formattedPlayers,
      guestPlayers,
      myCanLeave,
      ...billView,
      validTxCount: snapshot.stats.valid_count,
      matchDurationText: this._matchDuration(formattedRoom, snapshot.stats.last_valid_at),
      localVersion: room.version,
      teaProgress: progress,
      myUserId: myId,
      isOwner: room.owner_id === myId,
      roomStatus: room.status,
      isLoadingData: false
    };

    // 仅当推送中显式包含在线名单时才覆盖，避免 HTTP poll 覆盖掉 WS 的实时在线状态
    if (Array.isArray(payload.onlineUserIds)) {
      nextData.onlineUserIds = payload.onlineUserIds;
    }

    if (typeof payload.has_viewed_settle === 'number') {
      nextData.hasViewedSettle = this.data.hasViewedSettle || payload.has_viewed_settle === 1;
    }

    const viewedSettle =
      nextData.hasViewedSettle !== undefined ? nextData.hasViewedSettle : this.data.hasViewedSettle;

    const scopeChanged = this.data.activeBillTab !== 'total' && previousScope !== billView.perspectiveUserId;
    if (scopeChanged) {
      this._billWindow = null;
      nextData.displayTransactions = [];
      nextData.billHasMore = false;
    }
    const scoreUserChanged = this.data.myUserId !== myId;
    this.setData(nextData, () => {
      if (scoreUserChanged) this._refreshPendingScore();
      if (this.data.showScoreModal) this.updateScorePreview(this.data.inputScore, this.data.deductTeaChecked);
      this.drawTrendChart();
    });
    if (scopeChanged || !this._billPageTarget) this._billPageTarget = 1;
    if (room.version !== previousVersion || scopeChanged || this.data.billLoadError) {
      this._loadBillWindow();
    }

    if (room.status === 1) {
      this.clearDormancyTimer();
      this.closeWebSocket();
      if (!viewedSettle && !this.data.showSettleReport) {
        this.showSettleReportPage(formattedPlayers);
      }
    }
  },

  goBack: function () {
    if (this.data.roomInfo && this.data.roomInfo.status === 1) {
      wx.navigateBack({ delta: 1 });
    } else {
      wx.showModal({
        title: '退出房间',
        content: '退出后，你仍可通过输入房间号或扫码再次进入此房间。确认退出？',
        success: (res) => {
          if (res.confirm) {
            wx.navigateBack({ delta: 1 });
          }
        }
      });
    }
  },

  showQRCodePopup: function () {
    this.setData({ showQRCode: true });

    if (this.data.qrCodeUrl && this.data.qrCodeUrl.startsWith('http')) {
      return;
    }

    let envVersion = 'release';
    try {
      const accountInfo = wx.getAccountInfoSync();
      envVersion = accountInfo?.miniProgram?.envVersion || 'release';
    } catch (e) {}

    app.request({
      url: `/api/room/qrcode?room_code=${this.data.roomCode}&env_version=${envVersion}`,
      method: 'GET',
      loading: true,
      loadingTitle: '加载房间码...'
    }).then((res) => {
      if (res && res.qrCodeUrl) {
        this.setData({ qrCodeUrl: res.qrCodeUrl });
      }
    }).catch((err) => {
      console.error('获取微信小程序码失败', err);
    });
  },

  onCloseQRCode: function () {
    this.setData({ showQRCode: false });
  },

  copyRoomCode: function () {
    wx.setClipboardData({
      data: this.data.roomCode,
      success: () => {
        wx.showToast({ title: '房号已复制', icon: 'success' });
      }
    });
  },

  onInputFocus: function (e) {
    this.setData({ keyboardHeight: e.detail.height || 0 });
  },

  onInputBlur: function () {
    this.setData({ keyboardHeight: 0 });
  }
});
