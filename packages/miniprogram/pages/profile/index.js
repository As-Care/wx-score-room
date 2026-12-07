const app = getApp();
const { formatLocalTime, sanitizeScore } = require('../../utils/format');

Page({
  data: {
    statusBarHeight: 20,
    navBarHeight: 44,
    userInfo: null,
    activeTab: 0, // 0: 历史对局, 1: 我的战友
    historyRooms: [],
    friendsList: [],
    rawFriendsList: [],
    sortAscending: false,
    wins: 0,
    losses: 0,
    totalGames: 0,
    winRate: 0,
    totalScore: 0,

    // 分页与加载状态管理
    page: 1,
    limit: 20,
    hasMore: true,
    isLoading: false
  },

  _hasLoadedOnce: false,

  onLoad: function () {
    this.setData({
      statusBarHeight: app.globalData.statusBarHeight,
      navBarHeight: app.globalData.navBarHeight,
      userInfo: app.globalData.userInfo
    });

    this._hasLoadedOnce = true;
    this.loadProfileData(true, false);
  },

  onShow: function () {
    this.setData({ userInfo: app.globalData.userInfo });
    // 从房间页结算返回战绩中心时自动静默刷新最新战绩
    if (this._hasLoadedOnce) {
      this._hasLoadedOnce = false;
      return;
    }
    this.loadProfileData(true, false);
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
    if (this.data.isLoading) return;

    let targetPage = this.data.page;
    if (isRefresh) {
      targetPage = 1;
      this.setData({
        page: 1,
        hasMore: true
      });
    }

    if (!isRefresh && !this.data.hasMore) return;

    this.setData({ isLoading: true });
    const limit = this.data.limit;

    app.request({
      url: `/api/user/history?page=${targetPage}&limit=${limit}`,
      method: 'GET',
      loading: false
    }).then((data) => {
      const formattedHistory = (data.history || []).map((item) => ({
        ...item,
        final_score: sanitizeScore(item.final_score),
        accumulated_tea_money: sanitizeScore(item.accumulated_tea_money),
        created_at: item.created_at ? formatLocalTime(item.created_at) : ''
      }));

      const summary = data.summary || { total: 0, wins: 0, losses: 0, total_score: 0 };
      const wins = summary.wins || 0;
      const losses = summary.losses || 0;
      const total = summary.total || 0;
      const winRate = total > 0 ? Math.round((wins / total) * 100) : 0;
      const totalScore = sanitizeScore(summary.total_score);

      const newRooms = isRefresh ? formattedHistory : [...this.data.historyRooms, ...formattedHistory];
      const hasMoreData = formattedHistory.length === limit;

      const myId = app.globalData.userInfo ? app.globalData.userInfo.id : 0;
      const meItem = {
        friend_id: myId,
        nickname: (app.globalData.userInfo ? app.globalData.userInfo.nickname : '我') + ' (我)',
        avatar_url: app.globalData.userInfo ? app.globalData.userInfo.avatar_url : '',
        play_count: total,
        net_score: totalScore,
        isMe: true
      };

      const rawFriends = (data.friends || []).map((f) => ({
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

      if (isRefresh) wx.stopPullDownRefresh();
      if (isPullDown) {
        wx.showToast({ title: '战绩已刷新', icon: 'success', duration: 800 });
      }
    }).catch((err) => {
      this.setData({ isLoading: false });
      console.error('拉取战绩数据失败', err);
      if (isRefresh) wx.stopPullDownRefresh();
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

  goToRoom: function (e) {
    const roomId = e.currentTarget.dataset.roomId;
    const roomCode = e.currentTarget.dataset.roomCode;
    const roomStatus = e.currentTarget.dataset.roomStatus || 0;
    wx.navigateTo({
      url: `/pages/room/index?room_id=${roomId}&room_code=${roomCode}&status=${roomStatus}`
    });
  }
});
