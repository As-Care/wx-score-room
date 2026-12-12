const app = getApp();
const { formatLocalTime, sanitizeScore } = require('../../utils/format');

Page({
  data: {
    statusBarHeight: 20,
    navBarHeight: 44,
    navRightInset: 106,
    theme: 'light',
    userInfo: null,
    activeTab: 0, // 0: 历史对局, 1: 我的战友
    timeRange: 'all', // all | week | month | year
    timeRangeLabel: '全部',
    timeRanges: [
      { key: 'all', label: '全部' },
      { key: 'week', label: '本周' },
      { key: 'month', label: '本月' },
      { key: 'year', label: '今年' }
    ],
    historyRooms: [],
    hasOwnedRoom: false,
    friendsList: [],
    rawFriendsList: [],
    sortAscending: false,
    wins: 0,
    losses: 0,
    totalGames: 0,
    winRate: 0,
    totalScore: 0,

    // 战友交手详情弹窗
    showFriendDetail: false,
    friendDetailLoading: false,
    friendDetailInfo: null,
    friendDetailSummary: null,
    friendDetailRooms: [],

    // 好友备注弹窗
    showRemarkModal: false,
    remarkTarget: null,
    inputRemarkValue: '',
    keyboardHeight: 0,

    // 分页与加载状态管理
    page: 1,
    limit: 20,
    hasMore: true,
    isLoading: false
  },

  _hasLoadedOnce: false,
  _openedSwipeRoomId: null,
  _deletingRoom: false,
  _requestSeq: 0,

  getProfileCacheKey: function (range) {
    const userId = app.globalData.userInfo?.id;
    if (!userId) return '';
    return `profileHistoryCache_${userId}_${range || 'all'}`;
  },

  _applyRemarkToFriend: function (f) {
    if (!f || f.isMe) return f;
    const rawNickname = f.raw_nickname || f.nickname;
    const remark = app.getFriendRemark(f.friend_id);
    return {
      ...f,
      raw_nickname: rawNickname,
      remark,
      nickname: remark || rawNickname
    };
  },

  _applyRemarkToHistoryRoom: function (r) {
    const rawOwner = r.raw_owner_nickname || r.owner_nickname;
    return {
      ...r,
      raw_owner_nickname: rawOwner,
      owner_nickname: r.owner_id ? app.getDisplayName(r.owner_id, rawOwner) : rawOwner
    };
  },

  hydrateFromCache: function (range) {
    const key = this.getProfileCacheKey(range);
    if (!key) return false;
    try {
      const cached = wx.getStorageSync(key);
      if (!cached || !Array.isArray(cached.historyRooms) || !Array.isArray(cached.rawFriendsList)) return false;
      const rooms = cached.historyRooms.map((r) => this._applyRemarkToHistoryRoom(r));
      const ranked = cached.rawFriendsList.map((f) => this._applyRemarkToFriend(f));
      const sortAsc = this.data.sortAscending;
      const sortedFriends = [...ranked].sort((a, b) =>
        sortAsc ? a.net_score - b.net_score : b.net_score - a.net_score
      );
      this.setData({
        historyRooms: rooms,
        hasOwnedRoom: rooms.some((r) => r.is_owner),
        friendsList: sortedFriends,
        rawFriendsList: ranked,
        wins: cached.wins || 0,
        losses: cached.losses || 0,
        totalGames: cached.totalGames || 0,
        winRate: cached.winRate || 0,
        totalScore: sanitizeScore(cached.totalScore),
        hasMore: cached.hasMore !== false
      });
      return true;
    } catch {
      return false;
    }
  },

  saveProfileCache: function (range, snapshot) {
    const key = this.getProfileCacheKey(range);
    if (!key) return;
    try {
      wx.setStorageSync(key, snapshot);
    } catch {}
  },

  clearProfileCaches: function () {
    const userId = app.globalData.userInfo?.id;
    if (!userId) return;
    for (const item of this.data.timeRanges) {
      try {
        wx.removeStorageSync(`profileHistoryCache_${userId}_${item.key}`);
      } catch {}
    }
  },

  onLoad: function () {
    const theme = app.globalData.theme || 'light';
    app.applySystemTheme(theme);
    this.setData({
      theme,
      userInfo: app.globalData.userInfo
    });

    this._hasLoadedOnce = true;
    this.hydrateFromCache(this.data.timeRange);
    this.loadProfileData(true, false);
  },

  onResize: function () {
    this.setData(app.getNavigationLayout());
  },

  onShow: function () {
    const theme = app.globalData.theme || 'light';
    app.applySystemTheme(theme);
    this.setData({
      ...app.getNavigationLayout(),
      theme,
      userInfo: app.globalData.userInfo
    });
    // 从房间页结算返回战绩中心时自动静默刷新最新战绩
    if (this._hasLoadedOnce) {
      this._hasLoadedOnce = false;
      return;
    }
    this.loadProfileData(true, false);
  },

  onToggleTheme: function () {
    const nextTheme = app.toggleTheme();
    this.setData({ theme: nextTheme });
  },

  onPullDownRefresh: function () {
    this.loadProfileData(true, true);
  },

  onReachBottom: function () {
    if (this.data.activeTab === 0 && this.data.hasMore && !this.data.isLoading) {
      this.loadProfileData(false, false);
    }
  },

  loadProfileData: function (isRefresh = false, isPullDown = false) {
    if (!isRefresh && this.data.isLoading) return;

    let targetPage = this.data.page;
    if (isRefresh) {
      targetPage = 1;
      this.setData({
        page: 1,
        hasMore: true
      });
    }

    if (!isRefresh && !this.data.hasMore) return;

    const seq = ++this._requestSeq;
    const silentSWR = isRefresh && !isPullDown && this.data.historyRooms.length > 0;
    this.setData({ isLoading: !silentSWR });
    const limit = this.data.limit;
    const range = this.data.timeRange || 'all';

    app.request({
      url: `/api/user/history?page=${targetPage}&limit=${limit}&range=${range}${targetPage > 1 ? '&history_only=1' : ''}`,
      method: 'GET',
      loading: false,
      silent: silentSWR
    }).then((data) => {
      if (seq !== this._requestSeq) return;
      if (data.remarks && typeof data.remarks === 'object') {
        app.setFriendRemarks(data.remarks);
      }
      const myId = app.globalData.userInfo ? app.globalData.userInfo.id : 0;
      const formattedHistory = (data.history || []).map((item) => this._applyRemarkToHistoryRoom({
        ...item,
        is_owner: typeof item.is_owner === 'boolean' ? item.is_owner : item.owner_id === myId,
        final_score: sanitizeScore(item.final_score),
        accumulated_tea_money: sanitizeScore(item.accumulated_tea_money),
        created_at: item.created_at ? formatLocalTime(item.created_at) : ''
      }));

      if (targetPage > 1 && !data.summary) {
        this.setData({
          historyRooms: [...this.data.historyRooms, ...formattedHistory],
          hasOwnedRoom: this.data.hasOwnedRoom || formattedHistory.some(r => r.is_owner),
          hasMore: formattedHistory.length === limit,
          isLoading: false,
          page: targetPage + 1
        });
        return;
      }

      const summary = data.summary || { total: 0, wins: 0, losses: 0, total_score: 0 };
      const wins = summary.wins || 0;
      const losses = summary.losses || 0;
      const total = summary.total || 0;
      const winRate = total > 0 ? Math.round((wins / total) * 100) : 0;
      const totalScore = sanitizeScore(summary.total_score);

      const newRooms = isRefresh ? formattedHistory : [...this.data.historyRooms, ...formattedHistory];
      const hasMoreData = formattedHistory.length === limit;

      const meItem = {
        friend_id: myId,
        nickname: (app.globalData.userInfo ? app.globalData.userInfo.nickname : '我') + ' (我)',
        avatar_url: app.globalData.userInfo ? app.globalData.userInfo.avatar_url : '',
        play_count: total,
        net_score: totalScore,
        isMe: true
      };

      const rawFriends = (data.friends || []).map((f) => this._applyRemarkToFriend({
        ...f,
        net_score: sanitizeScore(f.net_score)
      }));
      const fullList = [...rawFriends, meItem];

      const rankedList = [...fullList].sort((a, b) => b.net_score - a.net_score);
      rankedList.forEach((item, index) => {
        item.rank = index + 1;
      });

      const sortAsc = this.data.sortAscending;
      const sortedFriends = [...rankedList].sort((a, b) =>
        sortAsc ? a.net_score - b.net_score : b.net_score - a.net_score
      );

      this.setData({
        historyRooms: newRooms,
        hasOwnedRoom: newRooms.some((r) => r.is_owner),
        friendsList: sortedFriends,
        rawFriendsList: rankedList,
        wins,
        losses,
        totalGames: total,
        winRate,
        totalScore,
        hasMore: hasMoreData,
        isLoading: false,
        page: targetPage + 1
      });

      if (isRefresh && targetPage === 1) {
        this.saveProfileCache(range, {
          historyRooms: formattedHistory,
          rawFriendsList: rankedList,
          wins,
          losses,
          totalGames: total,
          winRate,
          totalScore,
          hasMore: hasMoreData
        });
      }

      if (isRefresh) wx.stopPullDownRefresh();
      if (isPullDown) {
        wx.showToast({ title: '战绩已刷新', icon: 'success', duration: 800 });
      }
    }).catch((err) => {
      if (seq !== this._requestSeq) return;
      this.setData({ isLoading: false });
      console.error('拉取战绩数据失败', err);
      if (isRefresh) wx.stopPullDownRefresh();
    });
  },

  switchTimeRange: function (e) {
    const key = e.currentTarget.dataset.key;
    if (!key || key === this.data.timeRange) return;
    const found = this.data.timeRanges.find((r) => r.key === key);
    this.setData(
      {
        timeRange: key,
        timeRangeLabel: found ? found.label : '全部'
      },
      () => {
        if (!this.hydrateFromCache(key)) {
          this.setData({ historyRooms: [], friendsList: [], rawFriendsList: [] });
        }
        this.loadProfileData(true, false);
      }
    );
  },

  onFriendTap: function (e) {
    const friend = e.currentTarget.dataset.friend;
    if (!friend || friend.isMe || !friend.friend_id) return;

    this.setData({
      showFriendDetail: true,
      friendDetailLoading: true,
      friendDetailInfo: {
        id: friend.friend_id,
        raw_nickname: friend.raw_nickname || friend.nickname,
        remark: app.getFriendRemark(friend.friend_id),
        nickname: app.getDisplayName(friend.friend_id, friend.raw_nickname || friend.nickname),
        avatar_url: friend.avatar_url || ''
      },
      friendDetailSummary: null,
      friendDetailRooms: []
    });

    const range = this.data.timeRange || 'all';
    app.request({
      url: `/api/user/friend-detail?friend_id=${friend.friend_id}&range=${range}`,
      method: 'GET',
      loading: false
    }).then((res) => {
      const rooms = (res.rooms || []).map((r) => ({
        ...r,
        my_score: sanitizeScore(r.my_score),
        friend_score: sanitizeScore(r.friend_score),
        created_at: r.created_at ? formatLocalTime(r.created_at) : ''
      }));
      const summary = res.summary || {};
      const detailSource = res.friend || this.data.friendDetailInfo;
      const rawName = detailSource.raw_nickname || detailSource.nickname;
      const detailId = detailSource.id || friend.friend_id;
      const remark = app.getFriendRemark(detailId);
      this.setData({
        friendDetailInfo: {
          ...detailSource,
          id: detailId,
          raw_nickname: rawName,
          remark,
          nickname: remark || rawName
        },
        friendDetailSummary: {
          co_games: summary.co_games || 0,
          my_wins: summary.my_wins || 0,
          my_losses: summary.my_losses || 0,
          my_win_rate: summary.my_win_rate || 0,
          my_net_score: sanitizeScore(summary.my_net_score),
          friend_net_score: sanitizeScore(summary.friend_net_score),
          my_beat_friend_count: summary.my_beat_friend_count || 0,
          direct_given: sanitizeScore(summary.direct_given),
          direct_received: sanitizeScore(summary.direct_received),
          direct_net: sanitizeScore(summary.direct_net)
        },
        friendDetailRooms: rooms,
        friendDetailLoading: false
      });
    }).catch((err) => {
      console.error('拉取战友交手详情失败', err);
      this.setData({ friendDetailLoading: false });
    });
  },

  onCloseFriendDetail: function () {
    this.setData({ showFriendDetail: false });
  },

  onOpenRemarkModal: function (e) {
    const datasetFriend = e?.currentTarget?.dataset?.friend;
    let targetId = 0;
    let rawNickname = '';
    if (datasetFriend && !datasetFriend.isMe) {
      targetId = datasetFriend.friend_id || datasetFriend.id;
      rawNickname = datasetFriend.raw_nickname || datasetFriend.nickname || '';
    } else if (this.data.friendDetailInfo) {
      targetId = this.data.friendDetailInfo.id;
      rawNickname = this.data.friendDetailInfo.raw_nickname || this.data.friendDetailInfo.nickname || '';
    }
    if (!targetId) return;
    this.setData({
      showRemarkModal: true,
      remarkTarget: { id: targetId, raw_nickname: rawNickname },
      inputRemarkValue: app.getFriendRemark(targetId),
      keyboardHeight: 0
    });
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

  onRemarkFocus: function (e) {
    this.setData({ keyboardHeight: e.detail.height || 0 });
  },

  onRemarkBlur: function () {
    this.setData({ keyboardHeight: 0 });
  },

  submitFriendRemark: function () {
    if (this._savingRemark || !this.data.remarkTarget) return;
    const targetUserId = this.data.remarkTarget.id;
    const remark = String(this.data.inputRemarkValue || '').trim();
    if (remark.length > 32) {
      wx.showToast({ title: '备注最多 32 个字符', icon: 'none' });
      return;
    }

    this._savingRemark = true;
    app.request({
      url: '/api/user/remark',
      method: 'POST',
      data: { target_user_id: targetUserId, remark },
      loading: true,
      loadingTitle: '保存备注...'
    }).then((res) => {
      const savedRemark = typeof res?.remark === 'string' ? res.remark : remark;
      app.setSingleFriendRemark(targetUserId, savedRemark);
      this.clearProfileCaches();

      const updatedRaw = this.data.rawFriendsList.map((f) => this._applyRemarkToFriend(f));
      const sortAsc = this.data.sortAscending;
      const updatedFriends = [...updatedRaw].sort((a, b) =>
        sortAsc ? a.net_score - b.net_score : b.net_score - a.net_score
      );
      const updatedHistory = this.data.historyRooms.map((r) => this._applyRemarkToHistoryRoom(r));

      const nextData = {
        showRemarkModal: false,
        remarkTarget: null,
        inputRemarkValue: '',
        keyboardHeight: 0,
        rawFriendsList: updatedRaw,
        friendsList: updatedFriends,
        historyRooms: updatedHistory
      };

      if (this.data.friendDetailInfo && this.data.friendDetailInfo.id === targetUserId) {
        const rawName = this.data.friendDetailInfo.raw_nickname || this.data.friendDetailInfo.nickname;
        nextData.friendDetailInfo = {
          ...this.data.friendDetailInfo,
          raw_nickname: rawName,
          remark: savedRemark,
          nickname: savedRemark || rawName
        };
      }

      this.setData(nextData);
      wx.showToast({ title: savedRemark ? '备注已保存' : '已清除备注', icon: 'success', duration: 900 });
    }).catch(() => {}).finally(() => {
      this._savingRemark = false;
    });
  },

  goToCoRoom: function (e) {
    const roomId = e.currentTarget.dataset.roomId;
    const roomCode = e.currentTarget.dataset.roomCode;
    const roomStatus = e.currentTarget.dataset.roomStatus || 1;
    this.setData({ showFriendDetail: false });
    wx.navigateTo({
      url: `/pages/room/index?room_id=${roomId}&room_code=${roomCode}&status=${roomStatus}`
    });
  },

  switchTab: function (e) {
    const index = parseInt(e.currentTarget.dataset.index, 10);
    if (index === 1 && this.data.activeTab === 1) {
      this.toggleSortOrder();
      return;
    }
    this.setData({ activeTab: index });
  },

  toggleSortOrder: function () {
    const newOrder = !this.data.sortAscending;
    this.setData({ sortAscending: newOrder });
    this.sortFriendsList();
  },

  sortFriendsList: function () {
    const sortAsc = this.data.sortAscending;
    const sorted = [...this.data.rawFriendsList].sort((a, b) =>
      sortAsc ? a.net_score - b.net_score : b.net_score - a.net_score
    );
    this.setData({ friendsList: sorted });
  },

  goBack: function () {
    wx.navigateBack({ delta: 1 });
  },

  onSwipeOpen: function (e) {
    this._openedSwipeRoomId = e.detail.name;
  },

  onSwipeClose: function (e) {
    const { position, instance } = e.detail;
    const room = e.currentTarget.dataset.room;

    if (position !== 'right' || !room || !room.is_owner) {
      instance.close();
      setTimeout(() => {
        this._openedSwipeRoomId = null;
      }, 100);
      return;
    }

    if (this._deletingRoom) {
      instance.close();
      return;
    }

    wx.showModal({
      title: '删除房间',
      content: `确定要删除房间 [${room.room_code}] 吗？删除后该房间的所有流水、成员积分和战绩记录将被永久清除，无法恢复。`,
      confirmText: '确认删除',
      confirmColor: '#ee0a24',
      success: (res) => {
        if (!res.confirm) {
          instance.close();
          this._openedSwipeRoomId = null;
          return;
        }

        this._deletingRoom = true;
        app.request({
          url: '/api/room/delete',
          method: 'POST',
          data: { room_id: room.room_id },
          loading: true,
          loadingTitle: '正在删除...'
        }).then(() => {
          instance.close();
          this._openedSwipeRoomId = null;
          this.clearProfileCaches();
          wx.showToast({ title: '房间已删除', icon: 'success' });
          this.loadProfileData(true, false);
        }).catch(() => {
          instance.close();
          this._openedSwipeRoomId = null;
        }).finally(() => {
          this._deletingRoom = false;
        });
      },
      fail: () => {
        instance.close();
        this._openedSwipeRoomId = null;
      }
    });
  },

  goToRoom: function (e) {
    const roomId = e.currentTarget.dataset.roomId;
    // 如果当前卡片正处于左滑展开状态，点击卡片仅用于收起而不误跳进房间
    if (this._openedSwipeRoomId && String(this._openedSwipeRoomId) === String(roomId)) {
      return;
    }
    const roomCode = e.currentTarget.dataset.roomCode;
    const roomStatus = e.currentTarget.dataset.roomStatus || 0;
    wx.navigateTo({
      url: `/pages/room/index?room_id=${roomId}&room_code=${roomCode}&status=${roomStatus}`
    });
  }
});
