const app = getApp();
const { parseRoomCodeFromScan } = require('../../utils/format');
const { uploadAvatarFile } = require('../../utils/upload');

Page({
  data: {
    statusBarHeight: 20,
    navBarHeight: 44,
    navRightInset: 106,
    theme: 'light',
    avatarUrl: '',
    nickname: '',
    activeRoom: null,
    showJoinModal: false,
    roomCodeInput: '',
    inputFocus: false,
    keyboardHeight: 0,
    showExistingRoomModal: false,
    existingRoomCode: '',
    existingRoomId: '',
    existingRoomExpireMinutes: 30,
    announcement: ''
  },

  _submitting: false,

  onLoad: function (options) {
    const theme = app.globalData.theme || 'light';
    const cachedUser = app.globalData.userInfo;
    app.applySystemTheme(theme);
    this.setData({
      theme,
      avatarUrl: cachedUser?.avatar_url || '',
      nickname: cachedUser?.nickname || ''
    });

    this._launchOptions = options || {};
  },

  onResize: function () {
    this.setData(app.getNavigationLayout());
  },

  onShow: function () {
    this._visible = true;
    this._openingOffline = false;
    const theme = app.globalData.theme || 'light';
    this.setData({ ...app.getNavigationLayout(), theme });
    app.applySystemTheme(theme);

    const canAutoSync = () => this._visible && !this._openingOffline;
    const syncHome = (networkType) => {
      if (!canAutoSync()) return;
      if (networkType === 'none') {
        this.showLaunchInvitation();
        return;
      }
      this.fetchSystemConfig();
      this.initUserSession(canAutoSync).then(() => this.showLaunchInvitation());
    };
    if (typeof wx.getNetworkType === 'function') {
      wx.getNetworkType({
        success: ({ networkType }) => syncHome(networkType),
        fail: () => syncHome()
      });
    } else {
      syncHome();
    }
  },

  onHide: function () {
    this._visible = false;
  },

  onUnload: function () {
    this._visible = false;
  },

  showLaunchInvitation: function () {
    if (!this._visible || this._openingOffline || !this._launchOptions) return;
    const options = this._launchOptions;
    this._launchOptions = null;
    this.checkShareOptions(options);
  },

  goToOfflineLedger: function () {
    if (this._openingOffline) return;
    this._openingOffline = true;
    wx.navigateTo({
      url: '/pages/offline/index',
      fail: () => { this._openingOffline = false; }
    });
  },

  goToOfflineHistory: function () {
    if (this._openingOffline) return;
    this._openingOffline = true;
    wx.navigateTo({
      url: '/pages/offline-history/index',
      fail: () => { this._openingOffline = false; }
    });
  },

  onToggleTheme: function () {
    const nextTheme = app.toggleTheme();
    this.setData({ theme: nextTheme });
  },

  // 首页下拉刷新：实时同步进行中房间横幅与系统公告
  onPullDownRefresh: function () {
    return Promise.all([this.fetchSystemConfig(), this.initUserSession()]).then(([, ready]) => {
      if (!app._isHandlingAuthError) {
        wx.showToast({
          title: ready ? '已刷新' : '连接失败，请重试',
          icon: ready ? 'success' : 'none'
        });
      }
    }).finally(() => {
      wx.stopPullDownRefresh();
    });
  },

  goToActiveRoom: function () {
    const room = this.data.activeRoom;
    if (!room || this._submitting) return;

    this._submitting = true;
    app.request({
      url: '/api/room/join',
      method: 'POST',
      data: {
        room_code: room.room_code,
        nickname: this.data.nickname ? this.data.nickname.trim() : '',
        avatar_url: this.data.avatarUrl
      },
      loading: true,
      loadingTitle: '正在进入房间...',
      silent: true
    }).then((latestRoom) => {
      const isOwner = latestRoom.owner_id === app.globalData.userInfo?.id;
      if (latestRoom.status === 1) {
        // 房间已结算，清除“进行中”横幅并跳转查看最终账单
        this.setData({ activeRoom: null });
      }
      wx.navigateTo({
        url: `/pages/room/index?room_id=${latestRoom.id}&room_code=${latestRoom.room_code}&is_owner=${isOwner}&status=${latestRoom.status || 0}`
      });
    }).catch((err) => {
      // 房间已过期释放或不存在时，立即删除横幅并提示
      this.setData({ activeRoom: null });
      wx.showToast({
        title: err?.message || '该房间已过期释放',
        icon: 'none'
      });
    }).finally(() => {
      this._submitting = false;
    });
  },

  fetchSystemConfig: function () {
    return app.request({
      url: '/api/config',
      method: 'GET',
      silent: true
    }).then((res) => {
      if (!res) return;
      this.setData({
        announcement: res.announcement || ''
      });
      app.globalData.maintenanceMode = res.maintenance_mode === 1;
    }).catch((err) => {
      // 后端尚未部署 /api/config 或网络波动时静默降级，不打扰用户
      console.warn('获取系统配置降级跳过:', err?.message || err);
    });
  },

  onShareAppMessage: function () {
    return {
      title: '📝 打牌记账，轻松记分对账小助手',
      path: '/pages/index/index',
      imageUrl: 'https://score-room.carelife.top/common/wx-score-room-logo.png'
    };
  },

  onShareTimeline: function () {
    return {
      title: '📝 打牌记账，轻松记分对账小助手',
      query: '',
      imageUrl: 'https://score-room.carelife.top/common/wx-score-room-logo.png'
    };
  },

  initUserSession: function (canAutoSync) {
    if (this._sessionPromise) return this._sessionPromise;

    // 登录接口只返回基本资料，进行中房间由 /me 统一确认。
    const fetchMe = () => {
      if (canAutoSync && !canAutoSync()) return Promise.reject(new Error('首页已隐藏'));
      return app.request({ url: '/api/user/me', silent: true });
    };
    const loginAndFetchMe = () => this.executeFreshLogin(canAutoSync).then(fetchMe);
    const loadUser = app.globalData.token
      ? fetchMe().catch((err) => {
          if (err.code === 401) return loginAndFetchMe();
          throw err;
        })
      : loginAndFetchMe();

    this._sessionPromise = loadUser.then((user) => {
      this._verifiedToken = app.globalData.token;
      app.globalData.userInfo = user;
      wx.setStorageSync('userInfo', user);
      if (user.remarks && typeof user.remarks === 'object') {
        app.setFriendRemarks(user.remarks);
      }
      this.setData({
        avatarUrl: user.avatar_url || '',
        nickname: user.nickname || '',
        activeRoom: user.active_room || null
      });
      return true;
    }).catch(() => false).finally(() => {
      this._sessionPromise = null;
    });
    return this._sessionPromise;
  },

  executeFreshLogin: function (canAutoSync) {
    return app.login('', canAutoSync).catch((err) => {
      if (canAutoSync && !canAutoSync()) throw err;
      let isDevelop = false;
      try {
        isDevelop = wx.getAccountInfoSync()?.miniProgram?.envVersion === 'develop';
      } catch (e) {}
      if (isDevelop && !app.globalData.token && err.code !== 403) {
        return app.login('test_' + Math.random().toString(36).substring(2, 8), canAutoSync);
      }
      throw err;
    });
  },

  checkShareOptions: function (options) {
    let roomCode = parseRoomCodeFromScan(options.room_code || '');
    if (!roomCode && options.scene) {
      roomCode = parseRoomCodeFromScan(options.scene);
    }

    if (roomCode) {
      wx.showModal({
        title: '加入房间',
        content: `是否立即加入房间 ${roomCode}？`,
        success: (res) => {
          if (res.confirm) {
            this.executeJoinRoom(roomCode);
          }
        }
      });
    }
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
    this.setData({ nickname: e.detail.value });
  },

  onNicknameInput: function (e) {
    this.setData({ nickname: e.detail.value });
  },

  saveProfile: function () {
    if (this._submitting) return;
    setTimeout(() => {
      if (!this.checkSessionReady(() => this.saveProfile()) || this._submitting) return;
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
      }).catch((err) => {
        console.error('手动保存个人信息失败', err);
      }).finally(() => {
        this._submitting = false;
      });
    }, 100);
  },

  onCreateRoom: function (forceNew = false) {
    if (this._submitting) return;
    if (app.globalData.maintenanceMode) {
      wx.showModal({
        title: '系统维护中',
        content: '系统当前正在例行维护中，期间暂停创建房间。请稍后再试！',
        showCancel: false
      });
      return;
    }
    if (!this.checkSessionReady(() => this.onCreateRoom(forceNew))) return;
    if (!this.data.nickname.trim()) {
      wx.showToast({ title: '请先设置您的昵称', icon: 'none' });
      return;
    }

    this._submitting = true;
    app.request({
      url: '/api/room/create',
      method: 'POST',
      data: {
        nickname: this.data.nickname.trim(),
        avatar_url: this.data.avatarUrl,
        force_new: forceNew === true
      },
      loading: true,
      loadingTitle: '正在创建房间...'
    }).then((res) => {
      if (res.status === 'existing_single_room') {
        this.setData({
          showExistingRoomModal: true,
          existingRoomCode: res.room_code,
          existingRoomId: res.room_id,
          existingRoomExpireMinutes: res.expire_minutes !== undefined ? res.expire_minutes : 30
        });
      } else {
        this.setData({ showExistingRoomModal: false });
        wx.navigateTo({
          url: `/pages/room/index?room_id=${res.id}&room_code=${res.room_code}&is_owner=true`
        });
      }
    }).catch(() => {}).finally(() => {
      this._submitting = false;
    });
  },

  useExistingRoom: function () {
    this.setData({ showExistingRoomModal: false });
    wx.navigateTo({
      url: `/pages/room/index?room_id=${this.data.existingRoomId}&room_code=${this.data.existingRoomCode}&is_owner=true`
    });
  },

  createNewRoomForce: function () {
    this.setData({ showExistingRoomModal: false });
    this.onCreateRoom(true);
  },

  onCloseExistingRoomPopup: function () {
    this.setData({ showExistingRoomModal: false });
  },

  showJoinPopup: function () {
    if (!this.checkSessionReady(() => this.showJoinPopup())) return;
    if (!this.data.nickname.trim()) {
      wx.showToast({ title: '请先设置您的昵称', icon: 'none' });
      return;
    }
    this.setData({
      showJoinModal: true,
      roomCodeInput: '',
      inputFocus: false
    });
    setTimeout(() => {
      this.setData({ inputFocus: true });
    }, 320);
  },

  onCloseJoinPopup: function () {
    this.setData({
      showJoinModal: false,
      inputFocus: false,
      keyboardHeight: 0
    });
  },

  onInputFocus: function (e) {
    this.setData({ keyboardHeight: e.detail.height || 0 });
  },

  onInputBlur: function () {
    this.setData({ keyboardHeight: 0 });
  },

  focusInput: function () {
    this.setData({ inputFocus: true });
  },

  onRoomCodeInput: function (e) {
    const val = (e.detail.value || '').replace(/[^A-Za-z0-9]/g, '').toUpperCase().slice(0, 6);
    this.setData({ roomCodeInput: val });

    if (val.length === 6) {
      this.submitJoinRoom();
    }
  },

  submitJoinRoom: function () {
    const code = this.data.roomCodeInput;
    if (code.length < 6) return;

    this.setData({ showJoinModal: false, inputFocus: false });
    this.executeJoinRoom(code);
  },

  executeJoinRoom: function (roomCode) {
    if (this._submitting) return;
    if (!this.checkSessionReady(() => this.executeJoinRoom(roomCode))) return;
    if (app.globalData.maintenanceMode) {
      wx.showModal({
        title: '系统维护中',
        content: '系统当前正在例行维护中，期间暂停加入房间。请稍后再试！',
        showCancel: false
      });
      return;
    }

    this._submitting = true;
    app.request({
      url: '/api/room/join',
      method: 'POST',
      data: {
        room_code: String(roomCode).trim().toUpperCase(),
        nickname: this.data.nickname.trim(),
        avatar_url: this.data.avatarUrl
      },
      loading: true,
      loadingTitle: '正在加入房间...'
    }).then((room) => {
      const isOwner = room.owner_id === app.globalData.userInfo?.id;
      wx.navigateTo({
        url: `/pages/room/index?room_id=${room.id}&room_code=${room.room_code}&is_owner=${isOwner}`
      });
    }).catch(() => {}).finally(() => {
      this._submitting = false;
    });
  },

  onScanCode: function () {
    if (!this.checkSessionReady(() => this.onScanCode())) return;
    if (!this.data.nickname.trim()) {
      wx.showToast({ title: '请先设置您的昵称', icon: 'none' });
      return;
    }

    wx.scanCode({
      scanType: ['qrCode', 'wxCode'],
      success: (res) => {
        const roomCode = parseRoomCodeFromScan(res.result || res.path || '');
        if (roomCode) {
          this.executeJoinRoom(roomCode);
        } else {
          wx.showToast({ title: '未识别出合规的房间号', icon: 'none' });
        }
      },
      fail: () => {}
    });
  },

  goToProfile: function () {
    if (!this.checkSessionReady(() => this.goToProfile())) return;
    wx.navigateTo({
      url: '/pages/profile/index'
    });
  },

  checkSessionReady: function (onReady) {
    if (app.globalData.token && this._verifiedToken === app.globalData.token) return true;
    if (this._waitingForSession) return false;

    this._waitingForSession = true;
    this.initUserSession().then((ready) => {
      this._waitingForSession = false;
      if (ready) {
        onReady();
      } else if (!app._isHandlingAuthError) {
        wx.showToast({ title: '连接失败，请重试', icon: 'none' });
      }
    });
    return false;
  }
});
