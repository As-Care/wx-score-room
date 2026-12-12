const app = getApp();
import * as echarts from '../../components/ec-canvas/echarts';
const {
  sanitizeScore,
  formatTransactionsList,
  parseUtcTimestamp,
  formatDurationText
} = require('../../utils/format');
const { calculateSettleSchemes } = require('../../utils/settle');
const { uploadAvatarFile } = require('../../utils/upload');

const BILL_PAGE_SIZE = 30;
const WS_HEARTBEAT_INTERVAL = 45000; // 45s 心跳保活
const DORMANCY_TIMEOUT_MS = 300000;  // 5 分钟无活动自动休眠
const pendingScores = new Map();

function readPendingScore(key) {
  try {
    const entry = wx.getStorageSync(key) || null;
    if (entry) pendingScores.set(key, entry);
    else pendingScores.delete(key);
    return entry;
  } catch (err) {
    // 读取暂时失败时仍可重发已知的原请求。undefined 表示无法确认有无旧请求。
    return pendingScores.get(key);
  }
}

function newScoreRequestId() {
  const random = Array.from({ length: 4 }, () => Math.floor(Math.random() * 0x100000000).toString(36));
  return [Date.now().toString(36), ...random].join('-');
}

function sharedPlayerName(player) {
  const nickname = player.raw_nickname || player.nickname;
  return player.remark ? `${nickname}（${player.remark}）` : nickname;
}

function rankPlayers(players) {
  return [...players].sort((a, b) => b.score - a.score || a.user_id - b.user_id);
}

function buildSettleReport(players, teaTotal, recipientId) {
  const sortedPlayers = rankPlayers(players);
  return {
    sortedPlayers,
    mvpPlayer: sortedPlayers[0]?.score > 0 ? sortedPlayers[0] : null,
    hasSettleRemarks: players.some(p => p.remark),
    settleSchemes: calculateSettleSchemes(players, teaTotal, recipientId)
  };
}

Page({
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

  _billView: function (tab, filterId, players, myId, stats) {
    if (tab === 'player' && !players.some(p => p.user_id === filterId)) {
      const first = players.find(p => p.user_id !== myId) || players[0];
      filterId = first ? first.user_id : 0;
    }
    const player = tab === 'player' && players.find(p => p.user_id === filterId);
    const totals = player && stats && stats.player_totals.find(p => p.user_id === filterId);
    return {
      filterPlayerId: filterId,
      filterPlayerSummary: player ? {
        count: 0, income: 0, expense: 0, net: 0, ...totals, nickname: player.nickname
      } : null,
      perspectiveUserId: tab === 'player' ? filterId : myId
    };
  },

  _applyRemarksToTransactions: function (rows) {
    const resolveName = (id, raw) => (typeof app.getDisplayName === 'function' ? app.getDisplayName(id, raw) : raw);
    return (rows || []).map((t) => {
      const rawFrom = t.raw_from_nickname || t.from_nickname;
      const rawTo = t.raw_to_nickname || t.to_nickname;
      return {
        ...t,
        raw_from_nickname: rawFrom,
        raw_to_nickname: rawTo,
        from_nickname: resolveName(t.from_user_id, rawFrom),
        to_nickname: t.to_user_id > 0 ? resolveName(t.to_user_id, rawTo) : rawTo
      };
    });
  },

  _applyRemarkToPlayer: function (p) {
    const rawNickname = p.raw_nickname || p.nickname;
    const isGuest = p.is_guest ? 1 : 0;
    const remark = !isGuest && typeof app.getFriendRemark === 'function' ? app.getFriendRemark(p.user_id) : '';
    return {
      ...p,
      raw_nickname: rawNickname,
      remark,
      nickname: isGuest ? rawNickname : (remark || rawNickname),
      score: sanitizeScore(p.score),
      is_guest: isGuest,
      has_tx: p.has_tx ? 1 : 0
    };
  },

  syncFriendRemarksIfNeeded: function () {
    if (!app.globalData.token || app._remarksLoaded) return;
    app.request({ url: '/api/user/remarks', silent: true }).then((res) => {
      if (this._unloaded || !res || !res.remarks) return;
      app.setFriendRemarks(res.remarks);
      this._refreshRemarkDisplays();
    }).catch(() => {});
  },

  _refreshRemarkDisplays: function () {
    if (!this.data.players || !this.data.players.length) return;
    const updatedPlayers = this.data.players.map((p) => this._applyRemarkToPlayer(p));
    const guestPlayers = updatedPlayers.filter((p) => p.is_guest === 1);
    const nextData = {
      players: updatedPlayers,
      guestPlayers
    };

    if (this.data.selectedPlayer) {
      const matched = updatedPlayers.find((p) => p.user_id === this.data.selectedPlayer.user_id);
      if (matched) nextData.selectedPlayer = matched;
    }

    if (this._billSnapshot) {
      if (this._billSnapshot.head && Array.isArray(this._billSnapshot.head.rows)) {
        this._billSnapshot.head.rows = this._applyRemarksToTransactions(this._billSnapshot.head.rows);
      }
      if (Array.isArray(this._billSnapshot.legacyRows)) {
        this._billSnapshot.legacyRows = this._applyRemarksToTransactions(this._billSnapshot.legacyRows);
      }
      const billView = this._billView(
        this.data.activeBillTab,
        this.data.filterPlayerId,
        updatedPlayers,
        this.data.myUserId,
        this._billSnapshot.stats
      );
      Object.assign(nextData, billView);
    }

    if (this._billWindow && Array.isArray(this._billWindow.rows)) {
      this._billWindow.rows = this._applyRemarksToTransactions(this._billWindow.rows);
      nextData.displayTransactions = this._billWindow.rows;
    } else if (Array.isArray(this.data.displayTransactions) && this.data.displayTransactions.length) {
      nextData.displayTransactions = this._applyRemarksToTransactions(this.data.displayTransactions);
    }

    if (this.data.showSettleReport || this.data.roomStatus === 1) {
      Object.assign(nextData, buildSettleReport(
        updatedPlayers,
        this.data.roomInfo?.accumulated_tea_money || 0,
        this.data.selectedTeaRecipientId
      ));
    }

    this.setData(nextData, () => {
      if (this.data.isTrendExpanded) this.drawTrendChart();
    });
  },

  // 旧版服务端只支持全量快照；保留原始数据供本地分页，渲染层只接收当前列表。
  _legacyBillSnapshot: function (payload) {
    const sorted = [...(payload.transactions || [])].sort((a, b) => {
      const at = a.raw_created_at || a.created_at || '';
      const bt = b.raw_created_at || b.created_at || '';
      return at === bt ? b.id - a.id : (at < bt ? 1 : -1);
    });
    const rows = this._applyRemarksToTransactions(formatTransactionsList(sorted));
    const valid = rows.filter(t => t.is_undone !== 1);
    const playerTotals = (payload.players || []).map(p => {
      const related = valid.filter(t => t.from_user_id === p.user_id || t.to_user_id === p.user_id);
      const income = sanitizeScore(related.reduce((sum, t) => sum + (t.to_user_id === p.user_id ? t.amount - t.tea_deducted : 0), 0));
      const expense = sanitizeScore(related.reduce((sum, t) => sum + (t.from_user_id === p.user_id ? t.amount : 0), 0));
      return { user_id: p.user_id, count: related.length, income, expense, net: sanitizeScore(income - expense) };
    });
    return {
      version: payload.room.version, legacyRows: rows,
      stats: { total_count: rows.length, valid_count: valid.length, last_valid_at: valid[0]?.raw_created_at, player_totals: playerTotals }
    };
  },

  _billScope: function () {
    if (this.data.activeBillTab === 'personal') return this.data.myUserId;
    if (this.data.activeBillTab === 'player') return this.data.filterPlayerId;
    return 0;
  },

  _readBillPage: function (snapshot, scope, cursor) {
    if (snapshot.legacyRows) {
      const filtered = scope ? snapshot.legacyRows.filter(t => t.from_user_id === scope || t.to_user_id === scope) : snapshot.legacyRows;
      const start = Number(cursor) || 0;
      const end = start + BILL_PAGE_SIZE;
      return { rows: filtered.slice(start, end), cursor: end < filtered.length ? String(end) : null, version: snapshot.version };
    }
    if (!scope && !cursor) return snapshot.head;
    let url = `/api/room/transactions?room_id=${this.data.roomId}`;
    if (scope) url += `&user_id=${scope}`;
    if (cursor) url += `&cursor=${encodeURIComponent(cursor)}`;
    return app.request({ url, silent: true }).then(res => ({
      rows: this._applyRemarksToTransactions(formatTransactionsList(res.transactions)), cursor: res.bill_page.next_cursor, version: res.version
    }));
  },

  // 连续新增时保留已经翻过的历史；撤销会改变后续的有效局号，必须重读可见页。
  _mergeBillHead: function (previous, snapshot, head) {
    if (!previous || previous.pages < 2 || previous.snapshot.legacyRows || snapshot.legacyRows) return null;
    const old = previous.snapshot;
    const added = snapshot.stats.total_count - old.stats.total_count;
    if (added < 0 || snapshot.stats.valid_count - old.stats.valid_count !== added ||
        snapshot.names !== old.names || !old.head.rows.length ||
        snapshot.head.rows.findIndex(t => t.id === old.head.rows[0].id) !== added) return null;
    const overlap = head.rows.findIndex(t => t.id === previous.rows[0]?.id);
    if (overlap < 0 || !head.rows.slice(overlap).every((t, i) => t.id === previous.rows[i]?.id)) return null;
    return { ...previous, snapshot, rows: head.rows.slice(0, overlap).concat(previous.rows) };
  },

  _loadBillWindow: async function () {
    const snapshot = this._billSnapshot;
    if (!snapshot || this._unloaded) return;
    const scope = this._billScope();
    const previous = this._billWindow?.scope === scope ? this._billWindow : null;
    const request = {};
    this._billRequest = request;
    this.setData({ billLoading: true, billLoadError: false });
    let window = previous?.snapshot.version === snapshot.version ? previous : null;
    try {
      while (!window || (window.pages < this._billPageTarget && window.cursor)) {
        const result = this._readBillPage(snapshot, scope, window?.cursor);
        const page = result && typeof result.then === 'function' ? await result : result;
        if (this._billRequest !== request) return;
        if (page.version !== snapshot.version) {
          await this.pollRoomData();
          if (this._billRequest !== request) return;
          throw new Error('房间账单已更新');
        }
        if (!window) {
          window = this._mergeBillHead(previous, snapshot, page) || {
            scope, snapshot, rows: page.rows, cursor: page.cursor, pages: 1
          };
        } else {
          window = { ...window, rows: window.rows.concat(page.rows), cursor: page.cursor, pages: window.pages + 1 };
        }
        this._billWindow = window;
        this.setData({ displayTransactions: window.rows, billHasMore: !!window.cursor });
      }
    } catch (err) {
      if (this._billRequest === request && !this.handleRoomAccessLost(err)) this.setData({ billLoadError: true });
    } finally {
      if (this._billRequest === request) {
        this._billRequest = null;
        this.setData({ billLoading: false });
      }
    }
  },

  onLoadMoreBills: function () {
    if (this.data.billLoading) return;
    if (!this._billSnapshot) {
      this.setData({ billLoading: true, billLoadError: false });
      return this.pollRoomData();
    }
    if (!this.data.billLoadError) {
      if (!this.data.billHasMore) return;
      this._billPageTarget = (this._billWindow?.pages || 1) + 1;
    }
    return this._loadBillWindow();
  },

  handleRoomAccessLost: function (err) {
    const msg = (err && err.message) || '';
    if (msg.includes('不是该房间成员') || msg.includes('房间不存在') || msg.includes('过期释放')) {
      if (!this._kickedHandled) {
        this._kickedHandled = true;
        this.stopDurationTimer();
        this.clearDormancyTimer();
        this.closeWebSocket();
        wx.showModal({
          title: '提示',
          content: msg.includes('不是该房间成员') ? '您已不在该房间内（可能已被房主移出）' : '该房间已不存在或已被释放',
          showCancel: false,
          success: () => {
            wx.reLaunch({ url: '/pages/index/index' });
          }
        });
      }
      return true;
    }
    return false;
  },

  onPullDownRefresh: function () {
    if (this.data.roomStatus !== 1 && (this.isDormant || !this.socketTask)) {
      this.isDormant = false;
      this.connectWebSocket();
    }
    this.forceRefreshData(true);
  },

  onShareAppMessage: function () {
    const isSettled = this.data.roomStatus === 1 || (this.data.roomInfo && this.data.roomInfo.status === 1);

    if (isSettled) {
      const winner = rankPlayers(this.data.players)[0];
      const mvpName = winner?.score > 0 ? sharedPlayerName(winner) : '';
      const title = mvpName
        ? `🏆 房间 [${this.data.roomCode}] 结算：大赢家是【${mvpName}】！快来核对账单吧！`
        : `📊 房间 [${this.data.roomCode}] 对账单已出炉，快来核对明细！`;
      return {
        title,
        path: `/pages/index/index?room_code=${this.data.roomCode}`
      };
    }

    return {
      title: `🎮 邀请你加入我的记账房: ${this.data.roomCode}，来联机对局吧！`,
      path: `/pages/index/index?room_code=${this.data.roomCode}`
    };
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

  // 建立 WebSocket 连接实现 0 延迟实时推送
  connectWebSocket: function () {
    if (!this.isPageVisible || !this.data.roomId || this.data.roomStatus === 1) return;

    this.closeWebSocket();
    this.isDormant = false;

    this.setData({
      wsStatusClass: 'yellow',
      wsStatusText: '正在连接中...'
    });

    const apiProtocol = app.globalData.apiUrl.startsWith('https') ? 'wss' : 'ws';
    const domain = app.globalData.apiUrl.replace(/^https?:\/\//, '').replace(/\/$/, '');
    const wsUrl = `${apiProtocol}://${domain}/api/room/ws?bill_paged=1&room_id=${this.data.roomId}&token=${encodeURIComponent(
      app.globalData.token || ''
    )}`;

    const socketTask = wx.connectSocket({
      url: wsUrl,
      fail: (err) => {
        console.error('WebSocket 发起连接失败', err);
        this.setData({
          wsStatusClass: 'yellow',
          wsStatusText: '正在重连中...'
        });
      }
    });

    this.socketTask = socketTask;

    socketTask.onOpen(() => {
      if (this.socketTask !== socketTask) return;
      this.setData({
        wsStatusClass: 'green',
        wsStatusText: '已连接'
      });
      this.startHeartbeat();
      this.startDormancyTimer();
      // 如入房请求仍在途，等它应用版本后再补拉握手期间错过的更新。
      if (this._pollPromise) {
        this._pollPromise.then(() => { if (this.socketTask === socketTask) this.pollRoomData(); });
      } else {
        this.pollRoomData();
      }
    });

    socketTask.onMessage((res) => {
      if (this.socketTask !== socketTask) return;
      try {
        const data = JSON.parse(res.data);
        if (data.type === 'pong') {
          return;
        }
        if (data.type === 'online_status') {
          this.setData({
            onlineUserIds: Array.isArray(data.onlineUserIds) ? data.onlineUserIds : []
          });
        } else if (data.type === 'update') {
          this.applyRoomData(data);
          this.startDormancyTimer();
        }
      } catch (err) {
        console.error('解析 WebSocket 推送数据失败', err);
      }
    });

    socketTask.onClose(() => {
      if (this.socketTask !== socketTask) return;
      this.socketTask = null;
      this.stopHeartbeat();

      if (this.isDormant || !this.isPageVisible || this.data.roomStatus === 1) {
        return;
      }

      this.setData({
        wsStatusClass: 'yellow',
        wsStatusText: '连接已断开，正在重连...'
      });

      if (!this.reconnectTimer && this.data.roomId) {
        this.reconnectTimer = setTimeout(() => {
          this.reconnectTimer = null;
          if (this.isPageVisible && !this.isDormant && !this.socketTask && this.data.roomStatus !== 1) {
            this.connectWebSocket();
          }
        }, 3000);
      }
    });

    socketTask.onError((err) => {
      console.error('WebSocket 连接发生异常', err);
    });
  },

  startHeartbeat: function () {
    this.stopHeartbeat();
    this.heartbeatTimer = setInterval(() => {
      if (this.socketTask && !this.isDormant && this.isPageVisible) {
        this.socketTask.send({
          data: '{"type":"ping"}',
          fail: () => {}
        });
      }
    }, WS_HEARTBEAT_INTERVAL);
  },

  stopHeartbeat: function () {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  },

  closeWebSocket: function () {
    this.stopHeartbeat();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.socketTask) {
      const task = this.socketTask;
      this.socketTask = null;
      try {
        task.close({});
      } catch (e) {}
    }
  },

  clearDormancyTimer: function () {
    if (this.dormancyTimer) {
      clearTimeout(this.dormancyTimer);
      this.dormancyTimer = null;
    }
  },

  startDormancyTimer: function () {
    this.clearDormancyTimer();
    if (this.data.roomStatus !== 1 && !this.isDormant && this.isPageVisible) {
      this.dormancyTimer = setTimeout(() => {
        this.enterDormancy();
      }, DORMANCY_TIMEOUT_MS);
    }
  },

  enterDormancy: function () {
    if (this.data.roomStatus === 1) return;
    this.isDormant = true;
    this.closeWebSocket();
    this.setData({
      wsStatusClass: 'grey',
      wsStatusText: '连接已休眠，点击屏幕或开始记分时自动激活'
    });
  },

  wakeUpConnection: function () {
    if (this.data.roomStatus === 1) return;
    if (this.isDormant || !this.socketTask) {
      this.isDormant = false;
      this.connectWebSocket();
      this.pollRoomData();
    }
  },

  onPageTouch: function () {
    if (this.data.roomStatus === 1) return;
    if (this.isDormant) {
      this.wakeUpConnection();
    } else {
      this.startDormancyTimer();
    }
  },

  pollRoomData: function () {
    if (!this.data.roomId) return;

    if (this._pollPromise) return this._pollPromise;
    this._pollPromise = app.request({
      url: `/api/room/poll?bill_paged=1&room_id=${this.data.roomId}&local_version=${this.data.localVersion}`,
      method: 'GET',
      silent: true
    }).then((res) => {
      if (res.has_update) {
        this.applyRoomData(res);
      } else {
        const hasViewed = this.data.hasViewedSettle || res.has_viewed_settle === 1;
        this.setData({
          hasViewedSettle: hasViewed,
          isLoadingData: false
        });
        if (this.data.roomInfo && this.data.roomInfo.status === 1) {
          this.closeWebSocket();
          if (!hasViewed && !this.data.showSettleReport) {
            this.showSettleReportPage(this.data.players);
          }
        }
      }
    }).catch((err) => {
      console.error('房间数据同步失败', err);
      if (!this._billSnapshot) this.setData({ billLoading: false, billLoadError: true });
      this.setData({ isLoadingData: false });
      this.handleRoomAccessLost(err);
    }).finally(() => { this._pollPromise = null; });
    return this._pollPromise;
  },

  // 手动强制同步刷新分数（支持按钮点击与页面下拉刷新）
  forceRefreshData: function (fromPullDown = false) {
    const isPullDown = fromPullDown === true;
    if (!this.data.roomId) {
      if (isPullDown) wx.stopPullDownRefresh();
      return;
    }
    if (this.data.isRefreshing) {
      if (isPullDown) wx.stopPullDownRefresh();
      return;
    }
    this.setData({ isRefreshing: true });

    return app.request({
      url: `/api/room/poll?bill_paged=1&room_id=${this.data.roomId}&local_version=-1`,
      method: 'GET',
      silent: true
    }).then((res) => {
      if (res.room) {
        this.applyRoomData(res);
      }
      wx.showToast({ title: '分数已同步', icon: 'success', duration: 800 });
    }).catch((err) => {
      console.error('手动刷新分数失败', err);
      if (!this._billSnapshot) this.setData({ billLoading: false, billLoadError: true });
      if (!this.handleRoomAccessLost(err)) {
        wx.showToast({ title: (err && err.message) || '刷新失败', icon: 'none' });
      }
    }).finally(() => {
      this.setData({ isRefreshing: false, isLoadingData: false });
      if (isPullDown) {
        wx.stopPullDownRefresh();
      }
    });
  },

  showSettleReportPage: function (players) {
    this.setData({
      ...buildSettleReport(players, this.data.roomInfo.accumulated_tea_money, this.data.selectedTeaRecipientId),
      showSettleReport: true
    });
  },

  _selectBillView: function (tab, filterId) {
    const billView = this._billView(tab, filterId, this.data.players, this.data.myUserId, this._billSnapshot?.stats);
    if (this.data.activeBillTab === tab && this.data.filterPlayerId === billView.filterPlayerId) return;
    this._billWindow = null;
    this._billPageTarget = 1;
    this.setData({ activeBillTab: tab, ...billView, displayTransactions: [], billHasMore: false, billLoadError: false });
    return this._loadBillWindow();
  },

  switchBillTab: function (e) {
    return this._selectBillView(e.currentTarget.dataset.tab, this.data.filterPlayerId);
  },

  onSelectFilterPlayer: function (e) {
    const id = Number(e.currentTarget.dataset.id);
    if (id) return this._selectBillView('player', id);
  },

  onCloseSettleReport: function () {
    this.setData({
      showSettleReport: false,
      hasViewedSettle: true,
      selectedTeaRecipientId: null
    });
    this.reportSettleViewed();
  },

  exitRoomToHome: function () {
    this.setData({
      hasViewedSettle: true,
      selectedTeaRecipientId: null
    });
    this.reportSettleViewed();
    wx.reLaunch({
      url: '/pages/index/index'
    });
  },

  reportSettleViewed: function () {
    if (!this.data.roomId) return;
    app.request({
      url: '/api/room/view-settle',
      method: 'POST',
      data: { room_id: this.data.roomId },
      silent: true
    }).catch((err) => {
      console.error('上报结算单已读失败:', err);
    });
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

  showTeaPopup: function () {
    this.setData({
      showTeaModal: true,
      inputTotalTea: this.data.roomInfo.total_tea_money || '',
      inputPerTxTea: this.data.roomInfo.tea_money_per_tx || '',
      inputTeaMode: this.data.roomInfo.tea_mode || 0
    });
  },

  onCloseTeaPopup: function () {
    this.setData({
      showTeaModal: false,
      keyboardHeight: 0
    });
  },

  _normalizeDecimalInput: function (rawVal) {
    let val = String(rawVal || '').replace(/[^\d.]/g, '');
    const parts = val.split('.');
    if (parts.length > 2) {
      val = parts[0] + '.' + parts.slice(1).join('');
    }
    if (parts[1] && parts[1].length > 2) {
      val = parts[0] + '.' + parts[1].substring(0, 2);
    }
    return val;
  },

  onTotalTeaChange: function (e) {
    this.setData({ inputTotalTea: this._normalizeDecimalInput(e.detail) });
  },

  changeTeaMode: function (e) {
    const mode = parseInt(e.currentTarget.dataset.mode, 10);
    this.setData({
      inputTeaMode: mode,
      inputPerTxTea: ''
    });
  },

  onPerTxTeaChange: function (e) {
    this.setData({ inputPerTxTea: this._normalizeDecimalInput(e.detail) });
  },

  submitTeaConfig: function () {
    if (this._submitting) return;
    const totalStr = String(this.data.inputTotalTea).trim();
    const perStr = String(this.data.inputPerTxTea).trim();
    const mode = this.data.inputTeaMode;

    if (totalStr !== '' && (!/^\d+(\.\d+)?$/.test(totalStr) || parseFloat(totalStr) <= 0)) {
      wx.showToast({ title: '总茶水费必须是正数', icon: 'none' });
      return;
    }
    if (perStr !== '' && (!/^\d+(\.\d+)?$/.test(perStr) || parseFloat(perStr) <= 0)) {
      wx.showToast({ title: '每笔扣除必须是正数', icon: 'none' });
      return;
    }

    const total = totalStr === '' ? 0 : parseFloat(totalStr);
    const per = perStr === '' ? 0 : parseFloat(perStr);

    if (mode === 0 && per > total && total > 0) {
      wx.showToast({ title: '每笔扣除不能大于总茶水费', icon: 'none' });
      return;
    }
    if (mode === 1 && per > 100) {
      wx.showToast({ title: '百分比不能超过100%', icon: 'none' });
      return;
    }

    this._submitting = true;
    app.request({
      url: '/api/room/set-tea',
      method: 'POST',
      data: {
        room_id: this.data.roomId,
        total_tea_money: total,
        tea_money_per_tx: per,
        tea_mode: mode
      },
      loading: true,
      loadingTitle: '正在保存配置...'
    }).then(() => {
      this.setData({ showTeaModal: false });
      wx.showToast({ title: '茶水规则已更新', icon: 'success', duration: 800 });
    }).catch(() => {}).finally(() => {
      this._submitting = false;
    });
  },

  confirmSettleRoom: function () {
    if (this._submitting) return;
    if (this.data.players.length <= 1) {
      wx.showModal({
        title: '结算提示',
        content: '当前房间内只有 1 名玩家，无法生成结算单。是否直接返回游戏大厅？',
        confirmText: '返回大厅',
        cancelText: '留在房间',
        success: (res) => {
          if (res.confirm) this.exitRoomToHome();
        }
      });
      return;
    }

    const hasValidTx = this.data.validTxCount > 0;
    if (!hasValidTx) {
      wx.showModal({
        title: '结算提示',
        content: '当前房间未产生有效分值，无法生成结算单。是否直接返回游戏大厅？',
        confirmText: '返回大厅',
        cancelText: '留在房间',
        success: (res) => {
          if (res.confirm) this.exitRoomToHome();
        }
      });
      return;
    }

    wx.showModal({
      title: '结算并结束',
      content: '结束游戏后，房间内所有人的积分将被锁定封盘，并生成最终成绩单，确认结算？',
      success: (res) => {
        if (!res.confirm || this._submitting) return;
        this._submitting = true;
        app.request({
          url: '/api/room/settle',
          method: 'POST',
          data: { room_id: this.data.roomId },
          loading: true,
          loadingTitle: '正在结算...'
        }).then(() => {
          if (this.data.roomStatus !== 1) return this.pollRoomData();
        }).catch(() => {}).finally(() => {
          this._submitting = false;
        });
      }
    });
  },

  // ===== 虚拟牌友与房内成员管理 =====
  showAddGuestPopup: function () {
    if (!this.data.isOwner || this.data.roomInfo.status === 1) return;
    this.setData({
      showAddGuestModal: true,
      inputGuestNickname: '',
      keyboardHeight: 0
    });
  },

  onCloseAddGuestPopup: function () {
    this.setData({
      showAddGuestModal: false,
      keyboardHeight: 0
    });
  },

  onGuestNicknameChange: function (e) {
    this.setData({ inputGuestNickname: e.detail || '' });
  },

  submitAddGuest: function () {
    if (this._submitting) return;
    const nickname = String(this.data.inputGuestNickname || '').trim();
    if (!nickname) {
      wx.showToast({ title: '请输入虚拟牌友昵称', icon: 'none' });
      return;
    }
    if (nickname.length > 16) {
      wx.showToast({ title: '昵称最多 16 个字', icon: 'none' });
      return;
    }

    this._submitting = true;
    app.request({
      url: '/api/room/guest/add',
      method: 'POST',
      data: {
        room_id: this.data.roomId,
        nickname
      },
      loading: true,
      loadingTitle: '添加中...'
    }).then(() => {
      this.setData({
        showAddGuestModal: false,
        inputGuestNickname: '',
        keyboardHeight: 0
      });
      wx.showToast({ title: '已添加虚拟牌友', icon: 'success', duration: 900 });
    }).catch(() => {}).finally(() => {
      this._submitting = false;
    });
  },

  showMemberPopup: function () {
    if (this.data.roomInfo.status === 1) return;
    this.setData({ showMemberModal: true });
  },

  onCloseMemberPopup: function () {
    this.setData({ showMemberModal: false });
  },

  onOpenGuestProxyScore: function (e) {
    const guest = e.currentTarget.dataset.user;
    if (!guest || !this.data.isOwner || this.data.roomInfo.status === 1) return;
    this.setData({ showMemberModal: false });
    this._openScoreModalForPlayer(guest, 'guest_pay_out');
  },

  onOpenRenameGuest: function (e) {
    const guest = e.currentTarget.dataset.user;
    if (!guest || !this.data.isOwner || this.data.roomInfo.status === 1 || guest.is_guest !== 1) return;
    this.setData({
      showMemberModal: false,
      showRenameGuestModal: true,
      renameGuestTarget: guest,
      inputRenameGuestNickname: guest.nickname || '',
      keyboardHeight: 0
    });
  },

  onCloseRenameGuestPopup: function () {
    this.setData({
      showRenameGuestModal: false,
      renameGuestTarget: null,
      keyboardHeight: 0
    });
  },

  onRenameGuestInput: function (e) {
    this.setData({ inputRenameGuestNickname: e.detail || '' });
  },

  submitRenameGuest: function () {
    if (this._submitting || !this.data.renameGuestTarget) return;
    const nickname = String(this.data.inputRenameGuestNickname || '').trim();
    if (!nickname) {
      wx.showToast({ title: '请输入虚拟牌友昵称', icon: 'none' });
      return;
    }
    if (nickname.length > 16) {
      wx.showToast({ title: '昵称最多 16 个字', icon: 'none' });
      return;
    }

    this._submitting = true;
    app.request({
      url: '/api/room/guest/rename',
      method: 'POST',
      data: {
        room_id: this.data.roomId,
        target_user_id: this.data.renameGuestTarget.user_id,
        nickname
      },
      loading: true,
      loadingTitle: '修改中...'
    }).then(() => {
      this.setData({
        showRenameGuestModal: false,
        renameGuestTarget: null,
        inputRenameGuestNickname: '',
        keyboardHeight: 0
      });
      wx.showToast({ title: '昵称已更新', icon: 'success', duration: 900 });
    }).catch(() => {}).finally(() => {
      this._submitting = false;
    });
  },

  onKickMember: function (e) {
    if (this._submitting) return;
    const target = e.currentTarget.dataset.user;
    if (!target || !this.data.isOwner || this.data.roomInfo.status === 1) return;

    wx.showModal({
      title: '移出成员',
      content: `确定将【${target.nickname}】移出当前房间吗？`,
      confirmText: '确认移出',
      confirmColor: '#ee0a24',
      success: (res) => {
        if (!res.confirm || this._submitting) return;
        this._submitting = true;
        app.request({
          url: '/api/room/kick',
          method: 'POST',
          data: {
            room_id: this.data.roomId,
            target_user_id: target.user_id
          },
          loading: true,
          loadingTitle: '正在移出...'
        }).then(() => {
          wx.showToast({ title: '已移出该成员', icon: 'success', duration: 900 });
        }).catch(() => {}).finally(() => {
          this._submitting = false;
        });
      }
    });
  },

  onTransferOwner: function (e) {
    if (this._submitting) return;
    const target = e.currentTarget.dataset.user;
    if (!target || !this.data.isOwner || this.data.roomInfo.status === 1 || target.is_guest === 1) return;

    wx.showModal({
      title: '转让房主',
      content: `确定将房主权限转让给【${target.nickname}】吗？转让后您将变为普通玩家，由对方负责结算与成员管理。`,
      confirmText: '确认转让',
      success: (res) => {
        if (!res.confirm || this._submitting) return;
        this._submitting = true;
        app.request({
          url: '/api/room/transfer-owner',
          method: 'POST',
          data: {
            room_id: this.data.roomId,
            target_user_id: target.user_id
          },
          loading: true,
          loadingTitle: '正在转让...'
        }).then(() => {
          this.setData({ showMemberModal: false });
          wx.showToast({ title: `已转让给 ${target.nickname}`, icon: 'success' });
        }).catch(() => {}).finally(() => {
          this._submitting = false;
        });
      }
    });
  },

  onLeaveRoom: function () {
    if (this._submitting || this.data.isOwner || this.data.roomInfo.status === 1) return;
    wx.showModal({
      title: '退出房间',
      content: '确认退出当前房间并移除本人的入房占位吗？',
      confirmText: '确认退出',
      confirmColor: '#ee0a24',
      success: (res) => {
        if (!res.confirm || this._submitting) return;
        this._submitting = true;
        this._kickedHandled = true;
        app.request({
          url: '/api/room/leave',
          method: 'POST',
          data: { room_id: this.data.roomId },
          loading: true,
          loadingTitle: '正在退出...'
        }).then(() => {
          this.clearDormancyTimer();
          this.closeWebSocket();
          wx.showToast({ title: '已退出房间', icon: 'success', duration: 800 });
          setTimeout(() => {
            wx.reLaunch({ url: '/pages/index/index' });
          }, 500);
        }).catch(() => {
          this._kickedHandled = false;
        }).finally(() => {
          this._submitting = false;
        });
      }
    });
  },

  _buildPayersForTarget: function (targetUserId) {
    const myId = this.data.myUserId;
    const myPlayer = this.data.players.find((p) => p.user_id === myId);
    const list = [];
    if (myPlayer && myId !== targetUserId) {
      list.push({ user_id: myId, nickname: '我 (本人)', is_guest: 0 });
    }
    if (this.data.isOwner) {
      this.data.guestPlayers.forEach((g) => {
        if (g.user_id !== targetUserId) {
          list.push({ user_id: g.user_id, nickname: g.nickname, is_guest: 1 });
        }
      });
    }
    return list;
  },

  _buildRecipientsForGuest: function (guestUserId) {
    const list = this.data.players
      .filter((p) => p.user_id !== guestUserId)
      .map((p) => ({
        user_id: p.user_id,
        nickname: p.user_id === this.data.myUserId ? `${p.nickname} (我)` : p.nickname,
        raw_nickname: p.nickname,
        is_tea: false
      }));

    const room = this.data.roomInfo || {};
    if (room.total_tea_money > 0 && room.accumulated_tea_money < room.total_tea_money) {
      list.push({
        user_id: 0,
        nickname: '🍵 茶水金库',
        raw_nickname: '茶水金库',
        is_tea: true
      });
    }
    return list;
  },

  _openScoreModalForPlayer: function (clickedPlayer, preferredMode = 'pay_to_target') {
    if (this._refreshPendingScore()) {
      wx.showToast({ title: '请先重试上一笔记分', icon: 'none' });
      return;
    }
    const myId = this.data.myUserId;
    const isPureTea = clickedPlayer.user_id === myId;
    const room = this.data.roomInfo || {};
    const defaultDeductTea =
      room.tea_money_per_tx > 0 && room.accumulated_tea_money < room.total_tea_money;

    if (isPureTea) {
      const myPlayer = this.data.players.find((p) => p.user_id === myId) || clickedPlayer;
      this.setData({
        selectedPlayer: clickedPlayer,
        isPureTea: true,
        scoreMode: 'pay_to_target',
        myCurrentScore: sanitizeScore(myPlayer.score),
        payers: [],
        selectedPayerId: myId,
        selectedPayerName: '我',
        proxyRecipients: [],
        proxyRecipientId: null,
        proxyRecipientName: '',
        inputScore: '',
        deductTeaChecked: false,
        showScoreModal: true,
        scoreFieldFocus: false,
        previewTeaDeducted: 0,
        previewActualReceive: 0,
        avatarUrl: app.globalData.userInfo ? app.globalData.userInfo.avatar_url || '' : myPlayer.avatar_url || '',
        nickname: app.globalData.userInfo ? app.globalData.userInfo.nickname || '' : myPlayer.nickname || ''
      });
    } else if (this.data.isOwner && clickedPlayer.is_guest === 1 && preferredMode === 'guest_pay_out') {
      const recipients = this._buildRecipientsForGuest(clickedPlayer.user_id);
      const firstRec = recipients[0] || null;
      this.setData({
        selectedPlayer: clickedPlayer,
        isPureTea: false,
        scoreMode: 'guest_pay_out',
        payers: [],
        selectedPayerId: clickedPlayer.user_id,
        selectedPayerName: clickedPlayer.nickname,
        proxyRecipients: recipients,
        proxyRecipientId: firstRec ? firstRec.user_id : null,
        proxyRecipientName: firstRec ? firstRec.raw_nickname : '',
        inputScore: '',
        previewTeaDeducted: 0,
        previewActualReceive: 0,
        deductTeaChecked: firstRec && firstRec.user_id === 0 ? false : defaultDeductTea,
        showScoreModal: true,
        scoreFieldFocus: false
      });
    } else {
      const payers = this._buildPayersForTarget(clickedPlayer.user_id);
      const recipients =
        this.data.isOwner && clickedPlayer.is_guest === 1
          ? this._buildRecipientsForGuest(clickedPlayer.user_id)
          : [];
      const firstRec = recipients[0] || null;
      this.setData({
        selectedPlayer: clickedPlayer,
        isPureTea: false,
        scoreMode: 'pay_to_target',
        payers,
        selectedPayerId: myId,
        selectedPayerName: '我',
        proxyRecipients: recipients,
        proxyRecipientId: firstRec ? firstRec.user_id : null,
        proxyRecipientName: firstRec ? firstRec.raw_nickname : '',
        inputScore: '',
        previewTeaDeducted: 0,
        previewActualReceive: 0,
        deductTeaChecked: defaultDeductTea,
        showScoreModal: true,
        scoreFieldFocus: false
      });
    }

    setTimeout(() => {
      if (this.data.showScoreModal) {
        this.setData({ scoreFieldFocus: true });
      }
    }, 320);
  },

  onPlayerTap: function (e) {
    const clickedPlayer = e.currentTarget.dataset.user;
    if (!clickedPlayer) return;
    if (this.data.roomInfo.status === 1) {
      // 已结算房间内点击其他真实玩家时，仍可为其添加或修改备注
      if (clickedPlayer.user_id !== this.data.myUserId && clickedPlayer.is_guest !== 1) {
        this._openRemarkModalForPlayer(clickedPlayer);
      }
      return;
    }
    this._openScoreModalForPlayer(clickedPlayer, 'pay_to_target');
  },

  _openRemarkModalForPlayer: function (player) {
    if (!player || player.user_id === this.data.myUserId || player.is_guest === 1) return;
    const latest = this.data.players.find((p) => p.user_id === player.user_id) || player;
    this.setData({
      showScoreModal: false,
      showMemberModal: false,
      showRemarkModal: true,
      remarkTarget: latest,
      inputRemarkValue: app.getFriendRemark(latest.user_id),
      keyboardHeight: 0
    });
  },

  onOpenRemarkModal: function (e) {
    const player = e?.currentTarget?.dataset?.user || this.data.selectedPlayer;
    this._openRemarkModalForPlayer(player);
  },

  onCloseRemarkPopup: function () {
    this.setData({
      showRemarkModal: false,
      remarkTarget: null,
      inputRemarkValue: '',
      keyboardHeight: 0
    });
  },

  onRemarkInput: function (e) {
    this.setData({ inputRemarkValue: e.detail || '' });
  },

  onClearRemarkInput: function () {
    this.setData({ inputRemarkValue: '' });
  },

  submitFriendRemark: function () {
    if (this._submitting || !this.data.remarkTarget) return;
    const targetUserId = this.data.remarkTarget.user_id;
    const remark = String(this.data.inputRemarkValue || '').trim();
    if (remark.length > 32) {
      wx.showToast({ title: '备注最多 32 个字符', icon: 'none' });
      return;
    }

    this._submitting = true;
    app.request({
      url: '/api/user/remark',
      method: 'POST',
      data: { target_user_id: targetUserId, remark },
      loading: true,
      loadingTitle: '保存备注...'
    }).then((res) => {
      const savedRemark = typeof res?.remark === 'string' ? res.remark : remark;
      app.setSingleFriendRemark(targetUserId, savedRemark);
      // 同步清理战绩页本地缓存，确保返回战绩中心/我的战友时立即生效
      const myId = app.globalData.userInfo?.id;
      if (myId) {
        for (const range of ['all', 'week', 'month', 'year']) {
          try { wx.removeStorageSync(`profileHistoryCache_${myId}_${range}`); } catch {}
        }
      }
      this.setData({
        showRemarkModal: false,
        remarkTarget: null,
        inputRemarkValue: '',
        keyboardHeight: 0
      }, () => {
        this._refreshRemarkDisplays();
      });
      wx.showToast({ title: savedRemark ? '备注已保存' : '已清除备注', icon: 'success', duration: 900 });
    }).catch(() => {}).finally(() => {
      this._submitting = false;
    });
  },

  switchScoreMode: function (e) {
    const mode = e.currentTarget.dataset.mode;
    const selected = this.data.selectedPlayer;
    if (!selected || mode === this.data.scoreMode) return;

    const room = this.data.roomInfo || {};
    const defaultDeductTea =
      room.tea_money_per_tx > 0 && room.accumulated_tea_money < room.total_tea_money;

    if (mode === 'guest_pay_out') {
      const recipients = this._buildRecipientsForGuest(selected.user_id);
      const firstRec = recipients[0] || null;
      const deductTea = firstRec && firstRec.user_id === 0 ? false : defaultDeductTea;
      this.setData({
        scoreMode: 'guest_pay_out',
        selectedPayerId: selected.user_id,
        selectedPayerName: selected.nickname,
        proxyRecipients: recipients,
        proxyRecipientId: firstRec ? firstRec.user_id : null,
        proxyRecipientName: firstRec ? firstRec.raw_nickname : '',
        deductTeaChecked: deductTea
      }, () => {
        this.updateScorePreview(this.data.inputScore, deductTea);
      });
    } else {
      const payers = this._buildPayersForTarget(selected.user_id);
      this.setData({
        scoreMode: 'pay_to_target',
        payers,
        selectedPayerId: this.data.myUserId,
        selectedPayerName: '我',
        deductTeaChecked: defaultDeductTea
      }, () => {
        this.updateScorePreview(this.data.inputScore, defaultDeductTea);
      });
    }
  },

  onSelectPayer: function (e) {
    const payerId = parseInt(e.currentTarget.dataset.id, 10);
    const payer = (this.data.payers || []).find((p) => p.user_id === payerId);
    if (!payer) return;
    this.setData({
      selectedPayerId: payer.user_id,
      selectedPayerName: payer.user_id === this.data.myUserId ? '我' : payer.nickname
    });
  },

  onSelectProxyRecipient: function (e) {
    const recId = parseInt(e.currentTarget.dataset.id, 10);
    const rec = (this.data.proxyRecipients || []).find((r) => r.user_id === recId);
    if (!rec) return;
    const room = this.data.roomInfo || {};
    const defaultDeductTea =
      room.tea_money_per_tx > 0 && room.accumulated_tea_money < room.total_tea_money;
    const deductTea = rec.user_id === 0 ? false : defaultDeductTea;
    this.setData({
      proxyRecipientId: rec.user_id,
      proxyRecipientName: rec.raw_nickname,
      deductTeaChecked: deductTea
    }, () => {
      this.updateScorePreview(this.data.inputScore, deductTea);
    });
  },

  onCloseScorePopup: function () {
    this.setData({
      showScoreModal: false,
      keyboardHeight: 0,
      scoreFieldFocus: false
    });
  },

  updateScorePreview: function (scoreInput, deductTea) {
    const isTargetTeaVault =
      this.data.isPureTea || (this.data.scoreMode === 'guest_pay_out' && this.data.proxyRecipientId === 0);
    if (isTargetTeaVault) {
      this.setData({ previewTeaDeducted: 0, previewActualReceive: 0 });
      return;
    }
    // 与服务端相同，分值按 0.01 分计算，比例按 0.01% 计算。
    const room = this.data.roomInfo || {};
    const amountCents = Math.max(0, Math.round(sanitizeScore(scoreInput) * 100));
    const remainingCents = Math.round((room.total_tea_money || 0) * 100) - Math.round((room.accumulated_tea_money || 0) * 100);
    const rule = deductTea ? Math.round((room.tea_money_per_tx || 0) * 100) : 0;
    const requestedCents = room.tea_mode === 1 ? Math.round(amountCents * rule / 10000) : rule;
    const teaCents = Math.max(0, Math.min(requestedCents, remainingCents, amountCents));
    this.setData({
      previewTeaDeducted: teaCents / 100,
      previewActualReceive: (amountCents - teaCents) / 100
    });
  },

  onScoreValueChange: function (e) {
    const val = this._normalizeDecimalInput(e.detail);
    this.setData({ inputScore: val });
    this.updateScorePreview(val, this.data.deductTeaChecked);
  },

  onTeaSwitchChange: function (e) {
    this.setData({ deductTeaChecked: e.detail });
    this.updateScorePreview(this.data.inputScore, e.detail);
  },

  _scoreStorageKey: function () {
    const actorId = app.globalData.userInfo?.id;
    if (!actorId || actorId !== this.data.myUserId || !this.data.roomId) return '';
    return `pendingScore:${actorId}:${this.data.roomId}`;
  },

  _refreshPendingScore: function () {
    const key = this._scoreStorageKey();
    const entry = key ? readPendingScore(key) : null;
    if (entry !== undefined && (entry?.text || '') !== this.data.pendingScoreText) {
      this.setData({ pendingScoreText: entry?.text || '' });
    }
    return entry;
  },

  retryPendingScore: function () {
    if (this._submitting) return;
    const entry = this._refreshPendingScore();
    if (entry === undefined) {
      wx.showToast({ title: '读取记账记录失败，请重试', icon: 'none' });
    }
    if (entry) return this._sendScoreEntry(this._scoreStorageKey(), entry, true);
  },

  submitScore: function () {
    if (this._submitting) return;
    const key = this._scoreStorageKey();
    if (!key) {
      wx.showToast({ title: '登录信息已失效，请重新登录', icon: 'none' });
      return;
    }
    const amount = sanitizeScore(this.data.inputScore);
    if (amount <= 0) {
      wx.showToast({ title: '请输入正确的正数分值', icon: 'none' });
      return;
    }
    const fromId = this.data.selectedPayerId || this.data.myUserId;
    const recipientId = this.data.scoreMode === 'guest_pay_out'
      ? this.data.proxyRecipientId : this.data.selectedPlayer?.user_id;
    const toId = this.data.isPureTea ? 0 : recipientId;
    if (toId == null) {
      wx.showToast({ title: '请选择得分玩家', icon: 'none' });
      return;
    }
    const deductTea = toId !== 0 && this.data.deductTeaChecked;
    const pending = this._refreshPendingScore();
    if (pending === undefined) {
      wx.showToast({ title: '读取记账记录失败，请重试', icon: 'none' });
      return;
    }
    if (pending) {
      const previous = pending.body;
      if (previous.from_user_id === fromId && previous.to_user_id === toId &&
          previous.amount === amount && previous.deduct_tea === deductTea) {
        return this._sendScoreEntry(key, pending, true);
      }
      this.onCloseScorePopup();
      wx.showToast({ title: '请先重试上一笔记分', icon: 'none' });
      return;
    }

    if (toId === 0) {
      const room = this.data.roomInfo;
      if (room.total_tea_money <= 0) {
        wx.showToast({ title: '本房间未设置茶水规则，无需缴纳', icon: 'none' });
        return;
      }
      if (room.accumulated_tea_money >= room.total_tea_money) {
        wx.showToast({ title: '本房间茶水费已收满，无需缴纳', icon: 'none' });
        return;
      }
    }

    const playerName = id => this.data.players.find(p => p.user_id === id)?.nickname || `玩家 ${id}`;
    const from = fromId === this.data.myUserId ? '我' : playerName(fromId);
    const to = toId === 0 ? '茶水金库' : playerName(toId);
    const entry = {
      body: {
        request_id: newScoreRequestId(),
        room_id: this.data.roomId,
        from_user_id: fromId,
        to_user_id: toId,
        amount,
        deduct_tea: deductTea
      },
      text: `${from} → ${to}，${amount} 分`
    };
    try {
      wx.setStorageSync(key, entry);
      pendingScores.set(key, entry);
    } catch (err) {
      wx.showToast({ title: '无法保存本次记账，请重试', icon: 'none' });
      return;
    }
    return this._sendScoreEntry(key, entry, false);
  },

  _sendScoreEntry: function (key, entry, isRetry) {
    this._submitting = true;
    const loadingTitle = entry.body.to_user_id === 0 ? '正在缴纳茶水...' : '正在记账...';
    return app.request({
      url: '/api/room/score',
      method: 'POST',
      data: entry.body,
      loading: true,
      loadingTitle: isRetry ? '正在确认上一笔...' : loadingTitle
    }).then(() => {
      this._clearScoreEntry(key, entry);
      if (!this._unloaded && key === this._scoreStorageKey()) {
        this.onCloseScorePopup();
        if (isRetry) {
          wx.showToast({ title: '已确认这笔记分', icon: 'success' });
          if (this.isPageVisible) this.pollRoomData();
        }
      }
    }, err => {
      // 登录过期、封禁、网络错误和服务端异常都无法判断之前那次提交是否已入账。
      if (!err?.statusCode && [400, 403, 404, 409].includes(err?.code)) {
        this._clearScoreEntry(key, entry);
      } else if (!this._unloaded && key === this._scoreStorageKey()) {
        this.onCloseScorePopup();
      }
    }).finally(() => {
      this._submitting = false;
      if (!this._unloaded) this._refreshPendingScore();
    });
  },

  _clearScoreEntry: function (key, entry) {
    // 离开的旧页面也可能收到回执，只清除它提交的那一笔。
    if (readPendingScore(key)?.body.request_id !== entry.body.request_id) return;
    try {
      wx.removeStorageSync(key);
      pendingScores.delete(key);
    } catch (err) {
      wx.showToast({ title: '本地记账记录清除失败', icon: 'none' });
    }
  },

  onUndoTap: function (e) {
    if (this._submitting) return;
    const tx = e.currentTarget.dataset.tx;
    if (!tx || this.data.roomInfo.status === 1) return;

    wx.showModal({
      title: '撤销记账',
      content: `确定撤销 [${tx.from_nickname} ➔ ${tx.to_nickname} ${tx.amount}分] 这笔记录吗？积分和茶水费都将退回。`,
      success: (res) => {
        if (!res.confirm || this._submitting) return;
        this._submitting = true;
        app.request({
          url: '/api/room/undo',
          method: 'POST',
          data: {
            room_id: this.data.roomId,
            transaction_id: tx.id
          },
          loading: true,
          loadingTitle: '正在撤销...'
        }).then(() => {
          wx.showToast({ title: '撤销成功', icon: 'success' });
        }).catch(() => {}).finally(() => {
          this._submitting = false;
        });
      }
    });
  },

  onChooseAvatar: function (e) {
    const { avatarUrl } = e.detail;
    uploadAvatarFile(app, avatarUrl)
      .then((onlineUrl) => {
        this.setData({ avatarUrl: onlineUrl });
      })
      .catch(() => {});
  },

  onNicknameBlur: function (e) {
    this.setData({
      nickname: e.detail.value,
      keyboardHeight: 0
    });
  },

  onNicknameInput: function (e) {
    this.setData({ nickname: e.detail.value });
  },

  saveProfile: function () {
    if (this._submitting) return;
    setTimeout(() => {
      if (this._submitting) return;
      const nickname = this.data.nickname ? this.data.nickname.trim() : '';
      const avatarUrl = this.data.avatarUrl;

      if (!nickname) {
        wx.showToast({ title: '昵称不能为空', icon: 'none' });
        return;
      }

      this._submitting = true;
      app.request({
        url: '/api/user/update',
        method: 'POST',
        data: {
          nickname,
          avatar_url: avatarUrl
        },
        loading: true,
        loadingTitle: '保存中...'
      }).then((updatedUser) => {
        app.globalData.userInfo = updatedUser;
        wx.setStorageSync('userInfo', updatedUser);
        wx.showToast({ title: '保存成功', icon: 'success' });

        this.setData({
          myUserId: updatedUser.id,
          nickname: updatedUser.nickname || '',
          avatarUrl: updatedUser.avatar_url || ''
        });

        app.request({
          url: '/api/room/broadcast-update',
          method: 'POST',
          data: { room_id: this.data.roomId },
          silent: true
        }).catch((err) => {
          console.error('触发修改个人信息广播失败', err);
        });
      }).catch((err) => {
        console.error('手动保存个人信息失败', err);
      }).finally(() => {
        this._submitting = false;
      });
    }, 100);
  },

  onInputFocus: function (e) {
    this.setData({ keyboardHeight: e.detail.height || 0 });
  },

  onInputBlur: function () {
    this.setData({ keyboardHeight: 0 });
  },

  onQuickScoreTap: function (e) {
    const val = e.currentTarget.dataset.val;
    this.setData({ inputScore: val });
    this.updateScorePreview(val, this.data.deductTeaChecked);
  },

  drawTrendChart: async function () {
    const snapshot = this._billSnapshot;
    if (!snapshot || this.data.roomStatus !== 1 || !this.data.isTrendExpanded) return;
    if (this._chartBills?.version !== snapshot.version) {
      if (this._chartLoading === snapshot.version) return;
      this._chartLoading = snapshot.version;
      try {
        let rows = snapshot.stats.valid_count === 0 ? [] : snapshot.legacyRows;
        if (!rows) {
          rows = snapshot.head.rows.slice();
          let cursor = snapshot.head.cursor;
          while (cursor) {
            const page = await this._readBillPage(snapshot, 0, cursor);
            if (this._unloaded || !this.data.isTrendExpanded || snapshot.version !== this._billSnapshot.version) return;
            if (page.version !== snapshot.version) {
              await this.pollRoomData();
              if (page.version !== this._billSnapshot.version) throw new Error('房间版本已变更');
              return;
            }
            rows.push(...page.rows);
            cursor = page.cursor;
          }
        }
        this._chartBills = { version: snapshot.version, rows };
      } catch (err) {
        if (!this._unloaded && this.data.isTrendExpanded) {
          this.setData({ isTrendExpanded: false });
          wx.showToast({ title: '走势加载失败，请重试', icon: 'none' });
        }
        return;
      } finally {
        if (this._chartLoading === snapshot.version) this._chartLoading = null;
      }
    }

    const players = this.data.players || [];
    if (players.length === 0) return;

    wx.nextTick(() => {
      const chartComponent = this.selectComponent('#trendChartDom');
      if (!chartComponent) return;

      if (this.chartInstance) {
        try {
          this.chartInstance.setOption(this.getChartOption(), true);
        } catch (err) {
          console.error('更新 ECharts 失败', err);
        }
      } else {
        chartComponent.init((canvas, width, height, dpr) => {
          try {
            const chart = echarts.init(canvas, null, {
              width,
              height,
              devicePixelRatio: dpr
            });
            canvas.setChart(chart);
            this.chartInstance = chart;
            chart.setOption(this.getChartOption());
            return chart;
          } catch (err) {
            console.error('初始化 ECharts 失败', err);
          }
        });
      }
    });
  },

  getChartOption: function () {
    const players = this.data.players || [];
    const transactions = this._chartBills?.rows || [];
    const validTxs = [...transactions].filter((t) => t.is_undone !== 1).reverse();

    const playerHistory = {};
    const currentScores = {};
    players.forEach((p) => {
      playerHistory[p.user_id] = [0];
      currentScores[p.user_id] = 0;
    });

    validTxs.forEach((tx) => {
      const amount = sanitizeScore(tx.amount);
      const teaDeducted = sanitizeScore(tx.tea_deducted);

      if (currentScores[tx.from_user_id] !== undefined) {
        currentScores[tx.from_user_id] = sanitizeScore(currentScores[tx.from_user_id] - amount);
      }
      if (tx.to_user_id && currentScores[tx.to_user_id] !== undefined) {
        currentScores[tx.to_user_id] = sanitizeScore(currentScores[tx.to_user_id] + (amount - teaDeducted));
      }

      players.forEach((p) => {
        playerHistory[p.user_id].push(currentScores[p.user_id]);
      });
    });

    const rounds = Array.from({ length: validTxs.length + 1 }, (_, i) => `R${i}`);
    const lineColors = this.data.lineColors;

    const series = players.map((p, idx) => ({
      name: p.nickname,
      type: 'line',
      data: playerHistory[p.user_id],
      smooth: true,
      showSymbol: true,
      symbol: 'circle',
      symbolSize: 6,
      lineStyle: {
        width: 3,
        color: lineColors[idx % lineColors.length]
      },
      itemStyle: {
        color: lineColors[idx % lineColors.length]
      }
    }));

    const isDark = this.data.theme === 'dark';
    const axisTextColor = isDark ? '#8ea9a2' : '#809a96';
    const splitLineColor = isDark ? 'rgba(255, 255, 255, 0.08)' : '#eef3f1';

    return {
      color: lineColors,
      tooltip: {
        trigger: 'axis',
        axisPointer: {
          type: 'line',
          lineStyle: {
            color: isDark ? '#4a6b63' : '#b2c4c1',
            width: 1,
            type: 'dashed'
          }
        },
        backgroundColor: isDark ? 'rgba(24, 36, 33, 0.96)' : 'rgba(255, 255, 255, 0.95)',
        textStyle: {
          color: isDark ? '#e6f1ee' : '#596c68',
          fontSize: 11
        },
        borderWidth: 0,
        extraCssText: 'box-shadow: 0 4rpx 20rpx rgba(11, 155, 119, 0.15); border-radius: 16rpx;'
      },
      legend: {
        data: players.map((p) => p.nickname),
        top: 5,
        left: 'center',
        itemWidth: 12,
        itemHeight: 8,
        textStyle: {
          color: axisTextColor,
          fontSize: 10,
          fontFamily: 'sans-serif'
        }
      },
      grid: {
        left: '4%',
        right: '5%',
        bottom: '5%',
        top: '22%',
        containLabel: true
      },
      xAxis: {
        type: 'category',
        boundaryGap: false,
        data: rounds,
        axisLine: {
          lineStyle: { color: splitLineColor }
        },
        axisLabel: {
          color: axisTextColor,
          fontSize: 10
        }
      },
      yAxis: {
        type: 'value',
        axisLine: { show: false },
        axisTick: { show: false },
        splitLine: {
          lineStyle: { color: splitLineColor }
        },
        axisLabel: {
          color: axisTextColor,
          fontSize: 10
        }
      },
      series
    };
  },

  toggleTrendChart: function () {
    const nextState = !this.data.isTrendExpanded;
    this.setData({ isTrendExpanded: nextState }, () => {
      if (nextState) {
        setTimeout(() => {
          this.drawTrendChart();
        }, 150);
      }
    });
  },

  onOpenSettleReport: function () {
    this.showSettleReportPage(this.data.players);
  },

  // 一键复制文本格式对账单，方便直接粘贴发微信群
  copySettleBillText: function () {
    // 在匹配结算路径前按玩家生成分享名，避免同名或相同备注导致串人。
    const players = this.data.players.map(p => ({ ...p, nickname: sharedPlayerName(p) }));
    const teaTotal = sanitizeScore(this.data.roomInfo?.accumulated_tea_money);
    const { sortedPlayers, mvpPlayer, settleSchemes } = buildSettleReport(players, teaTotal, this.data.selectedTeaRecipientId);
    const lines = [`📊 房间 [${this.data.roomCode}] 结算对账单`];
    if (this.data.matchDurationText || this.data.validTxCount > 0) {
      lines.push(`⏱ 耗时：${this.data.matchDurationText || '不到1分钟'} · 有效记分：${this.data.validTxCount} 笔`);
    }
    if (mvpPlayer) {
      lines.push(`🏆 大赢家：${mvpPlayer.nickname} (+${mvpPlayer.score} 分)`);
    }
    lines.push('');
    lines.push('【战绩排行】');
    sortedPlayers.forEach((p, idx) => {
      const sign = p.score > 0 ? '+' : '';
      lines.push(`${idx + 1}. ${p.nickname}：${sign}${p.score} 分`);
    });

    if (teaTotal > 0) {
      let teaLine = `🍵 本局茶水：${teaTotal} 分`;
      if (this.data.selectedTeaRecipientId !== null && this.data.selectedTeaRecipientId !== undefined) {
        const recipient = players.find((p) => p.user_id === this.data.selectedTeaRecipientId);
        if (recipient) teaLine += `（由 ${recipient.nickname} 代收）`;
      }
      lines.push('');
      lines.push(teaLine);
    }

    if (settleSchemes.length > 0) {
      lines.push('');
      lines.push('【极简转账方案】');
      settleSchemes.forEach((s) => {
        lines.push(`${s.from} ➔ ${s.to}：${s.amount} 分`);
      });
    }

    wx.setClipboardData({
      data: lines.join('\n'),
      success: () => {
        wx.showToast({ title: '对账单已复制', icon: 'success' });
      }
    });
  },

  onSelectTeaRecipient: function (e) {
    const id = e.currentTarget.dataset.id;
    this.setData({ selectedTeaRecipientId: id }, () => {
      const settleSchemes = calculateSettleSchemes(
        this.data.players,
        this.data.roomInfo.accumulated_tea_money,
        id
      );
      this.setData({ settleSchemes });
    });
  }
});
