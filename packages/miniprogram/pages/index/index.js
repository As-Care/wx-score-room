const app = getApp();
const { parseRoomCodeFromScan } = require('../../utils/format');
const { uploadAvatarFile } = require('../../utils/upload');

Page({
  data: {
    statusBarHeight: 20,
    navBarHeight: 44,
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
  _isFirstShow: true,

  onLoad: function (options) {
    const theme = app.globalData.theme || 'light';
    app.applySystemTheme(theme);
    this.setData({
      statusBarHeight: app.globalData.statusBarHeight,
      navBarHeight: app.globalData.navBarHeight,
      theme
    });

    this.initUserSession().then(() => {
      this.checkShareOptions(options || {});
    });
  },

  onShow: function () {
    const theme = app.globalData.theme || 'light';
    if (this.data.theme !== theme) {
      this.setData({ theme });
    }
    app.applySystemTheme(theme);
    this.fetchSystemConfig();
    if (this._isFirstShow) {
      this._isFirstShow = false;
      return;
    }
    if (app.globalData.token) {
      this.refreshActiveRoom();
    }
  },

  onToggleTheme: function () {
    const nextTheme = app.toggleTheme();
    this.setData({ theme: nextTheme });
  },

  // 首页下拉刷新：实时同步进行中房间横幅与系统公告
  onPullDownRefresh: function () {
    const tasks = [this.fetchSystemConfig()];
    if (app.globalData.token) {
      tasks.push(this.refreshActiveRoom());
    }
    Promise.all(tasks).finally(() => {
      wx.stopPullDownRefresh();
      wx.showToast({ title: '已刷新', icon: 'success', duration: 800 });
    });
  },

  refreshActiveRoom: function () {
    return app.request({
      url: '/api/user/me',
      method: 'GET',
      silent: true
    }).then((user) => {
      if (!user) return;
      app.globalData.userInfo = user;
      wx.setStorageSync('userInfo', user);
      this.setData({
        avatarUrl: user.avatar_url || '',
        nickname: user.nickname || '',
        activeRoom: user.active_room || null
      });
    }).catch(() => {});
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

  initUserSession: function () {
    return new Promise((resolve) => {
      const cachedToken = app.globalData.token || wx.getStorageSync('token');

      if (cachedToken) {
        app.request({
          url: '/api/user/me',
          method: 'GET',
          silent: true
        }).then((user) => {
          app.globalData.token = cachedToken;
          app.globalData.userInfo = user;
          wx.setStorageSync('userInfo', user);

          this.setData({
            avatarUrl: user.avatar_url || '',
            nickname: user.nickname || '',
            activeRoom: user.active_room || null
          });
          resolve();
        }).catch(() => {
          app.clearSession();
          this.executeFreshLogin().then(resolve);
        });
      } else {
        this.executeFreshLogin().then(resolve);
      }
    });
  },

  executeFreshLogin: function () {
    return new Promise((resolve) => {
      app.login().then((user) => {
        this.setData({
          avatarUrl: user.avatar_url || '',
          nickname: user.nickname || ''
        });
        resolve();
      }).catch(() => {
        // 仅在微信开发者工具本地开发版 (develop) 且无 token 时允许降级假账号，避免正式版/体验版异常时重复创建假用户
        let isDevelop = false;
        try {
          const accountInfo = wx.getAccountInfoSync();
          isDevelop = accountInfo?.miniProgram?.envVersion === 'develop';
        } catch (e) {}

        if (isDevelop && !app.globalData.token) {
          const devToken = 'test_' + Math.random().toString(36).substring(2, 8);
          app.login(devToken).then((user) => {
            this.setData({
              avatarUrl: user.avatar_url || '',
              nickname: user.nickname || ''
            });
            resolve();
          }).catch(() => resolve());
        } else {
          resolve();
        }
      });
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
      if (!this.checkSessionReady() || this._submitting) return;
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
    if (!this.checkSessionReady()) return;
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
    if (!this.checkSessionReady()) return;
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
    if (!this.checkSessionReady()) return;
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
    if (!this.checkSessionReady()) return;
    wx.navigateTo({
      url: '/pages/profile/index'
    });
  },

  checkSessionReady: function () {
    if (!app.globalData.token) {
      wx.showToast({ title: '正在建立连接，请稍后...', icon: 'none' });
      return false;
    }
    return true;
  }
});
