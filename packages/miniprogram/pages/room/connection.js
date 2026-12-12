const WS_HEARTBEAT_INTERVAL = 45000; // 45s 心跳保活
const DORMANCY_TIMEOUT_MS = 300000;  // 5 分钟无活动自动休眠

module.exports = (app, wx) => ({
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
  }
});
