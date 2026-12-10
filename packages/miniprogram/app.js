App({
  // 全局变量配置
  globalData: {
    // 后端服务器地址，本地调试用 http://127.0.0.1:8787，部署后替换为 Cloudflare Workers 域名
    apiUrl: 'https://wx-score-room.carelife.top',
    token: '',
    userInfo: null,
    friendRemarks: {},
    maintenanceMode: false,
    theme: 'light' // 'light' | 'dark'
  },

  _isHandlingAuthError: false,

  getNavigationLayout: function () {
    const layout = { statusBarHeight: 20, navBarHeight: 44, navRightInset: 106 };
    try {
      const info = typeof wx.getWindowInfo === 'function' ? wx.getWindowInfo() : wx.getSystemInfoSync();
      if (Number.isFinite(info.statusBarHeight) && info.statusBarHeight >= 0) {
        layout.statusBarHeight = info.statusBarHeight;
      }
      const menu = wx.getMenuButtonBoundingClientRect();
      if (menu && menu.height > 0 && menu.top >= layout.statusBarHeight) {
        layout.navBarHeight = menu.height + 2 * (menu.top - layout.statusBarHeight);
        if (menu.left > 0 && menu.left < info.windowWidth) {
          // 给系统胶囊留出完整宽度，主题开关与胶囊之间留 6px。
          layout.navRightInset = info.windowWidth - menu.left + 6;
        }
      }
    } catch {
      // 部分客户端启动时尚未提供胶囊尺寸，先使用预留空间。
    }
    return layout;
  },

  onLaunch: function () {
    // 从本地缓存中读取登录凭证、用户信息与夜间主题设置
    const token = wx.getStorageSync('token');
    const userInfo = wx.getStorageSync('userInfo');
    const savedTheme = wx.getStorageSync('theme');
    if (token) {
      this.globalData.token = token;
    }
    if (userInfo) {
      this.globalData.userInfo = userInfo;
      this.loadCachedFriendRemarks(userInfo.id);
    }
    this.globalData.theme = savedTheme === 'dark' ? 'dark' : 'light';
    this.applySystemTheme(this.globalData.theme);

    // 自动检测小程序新版本并提示重启更新
    this.checkAppUpdate();
  },

  checkAppUpdate: function () {
    if (typeof wx.getUpdateManager !== 'function') return;
    try {
      const updateManager = wx.getUpdateManager();
      updateManager.onCheckForUpdate((res) => {
        if (res && res.hasUpdate) {
          console.log('[Update] 检测到小程序新版本，后台下载中');
        }
      });
      updateManager.onUpdateReady(() => {
        wx.showModal({
          title: '发现新版本',
          content: '新版本已准备就绪，重启小程序即可体验最新功能，是否立即更新？',
          confirmText: '立即更新',
          cancelText: '稍后再说',
          success: (res) => {
            if (res.confirm) {
              updateManager.applyUpdate();
            }
          }
        });
      });
      updateManager.onUpdateFailed(() => {
        console.warn('[Update] 新版本下载失败，下次启动将自动重试');
      });
    } catch (e) {
      console.warn('[Update] 版本检测初始化跳过:', e);
    }
  },

  applySystemTheme: function (theme) {
    const isDark = theme === 'dark';
    const bgColor = isDark ? '#101917' : '#edf2f0';
    try {
      if (typeof wx.setNavigationBarColor === 'function') {
        wx.setNavigationBarColor({
          frontColor: isDark ? '#ffffff' : '#000000',
          backgroundColor: bgColor,
          animation: { duration: 200, timingFunc: 'easeIn' },
          fail: () => {}
        });
      }
      if (typeof wx.setBackgroundColor === 'function') {
        wx.setBackgroundColor({
          backgroundColor: bgColor,
          backgroundColorTop: bgColor,
          backgroundColorBottom: bgColor,
          fail: () => {}
        });
      }
      if (typeof wx.setBackgroundTextStyle === 'function') {
        wx.setBackgroundTextStyle({
          textStyle: isDark ? 'light' : 'dark',
          fail: () => {}
        });
      }
    } catch (e) {}
  },

  toggleTheme: function () {
    const nextTheme = this.globalData.theme === 'dark' ? 'light' : 'dark';
    this.globalData.theme = nextTheme;
    wx.setStorageSync('theme', nextTheme);
    this.applySystemTheme(nextTheme);
    return nextTheme;
  },

  loadCachedFriendRemarks: function (userId) {
    const id = userId || this.globalData.userInfo?.id;
    if (!id || typeof wx.getStorageSync !== 'function') return {};
    try {
      const cached = wx.getStorageSync(`friendRemarks_${id}`);
      if (cached && typeof cached === 'object' && !Array.isArray(cached)) {
        this.globalData.friendRemarks = { ...cached };
        return this.globalData.friendRemarks;
      }
    } catch {}
    return this.globalData.friendRemarks || {};
  },

  setFriendRemarks: function (remarksMap) {
    const clean = {};
    if (remarksMap && typeof remarksMap === 'object') {
      for (const [k, v] of Object.entries(remarksMap)) {
        if (typeof v === 'string' && v.trim()) {
          clean[String(k)] = v.trim();
        }
      }
    }
    this.globalData.friendRemarks = clean;
    this._remarksLoaded = true;
    const id = this.globalData.userInfo?.id;
    if (id) {
      try {
        wx.setStorageSync(`friendRemarks_${id}`, clean);
      } catch {}
    }
    return clean;
  },

  setSingleFriendRemark: function (targetUserId, remark) {
    const next = { ...(this.globalData.friendRemarks || {}) };
    const trimmed = typeof remark === 'string' ? remark.trim() : '';
    if (trimmed) {
      next[String(targetUserId)] = trimmed;
    } else {
      delete next[String(targetUserId)];
    }
    return this.setFriendRemarks(next);
  },

  getFriendRemark: function (userId) {
    if (!userId) return '';
    return this.globalData.friendRemarks?.[String(userId)] || '';
  },

  getDisplayName: function (userId, fallbackNickname) {
    return this.getFriendRemark(userId) || fallbackNickname || '';
  },

  clearSession: function () {
    wx.removeStorageSync('token');
    wx.removeStorageSync('userInfo');
    this.globalData.token = '';
    this.globalData.userInfo = null;
    this.globalData.friendRemarks = {};
    this._remarksLoaded = false;
  },

  handleBannedState: function (message) {
    if (this._isHandlingAuthError) return;
    this.clearSession();
    // 首页静默校验的回包可能晚于进入本地离线页面。
    const pages = getCurrentPages();
    const currentRoute = pages[pages.length - 1]?.route;
    if (currentRoute === 'pages/offline/index' || currentRoute === 'pages/offline-history/index') return;
    this._isHandlingAuthError = true;

    wx.showModal({
      title: '账号已停用',
      content: message || '您的账号已被管理员封禁，无法使用系统服务',
      showCancel: false,
      confirmText: '我知道了',
      success: () => {
        this._isHandlingAuthError = false;
        wx.reLaunch({ url: '/pages/index/index' });
      },
      fail: () => {
        this._isHandlingAuthError = false;
      }
    });
  },

  // 统一封装请求方法，支持 silent 模式静默降级、Loading、Auth 头及统一异常处理
  request: function (options) {
    const that = this;
    const {
      url,
      method = 'GET',
      data = {},
      loading = false,
      loadingTitle = '加载中...',
      silent = false
    } = options;

    if (loading) {
      wx.showLoading({ title: loadingTitle, mask: true });
    }

    return new Promise((resolve, reject) => {
      const requestToken = that.globalData.token;
      const header = {
        'content-type': 'application/json'
      };
      if (requestToken) {
        header['Authorization'] = `Bearer ${requestToken}`;
      }

      wx.request({
        url: `${that.globalData.apiUrl}${url}`,
        method: method,
        data: data,
        header: header,
        timeout: 15000,
        success: (res) => {
          if (loading) wx.hideLoading();

          // 兼容小程序后端 HTTP 200 + 业务码 401。
          if (res.statusCode === 401 || (res.statusCode === 200 && res.data?.code === 401)) {
            const isCurrentSession = requestToken === that.globalData.token;
            if (isCurrentSession) that.clearSession();
            if (isCurrentSession && !silent && !that._isHandlingAuthError) {
              const pages = getCurrentPages();
              const currentRoute = pages.length ? pages[pages.length - 1].route : '';
              if (currentRoute !== 'pages/index/index') {
                that._isHandlingAuthError = true;
                wx.reLaunch({
                  url: '/pages/index/index',
                  complete: () => {
                    that._isHandlingAuthError = false;
                    wx.showToast({ title: '登录状态已失效，请重新登录', icon: 'none' });
                  }
                });
              }
            }
            const err = new Error(res.data?.message || '登录状态已失效');
            err.code = 401;
            reject(err);
            return;
          }

          // HTTP 403：账号封禁
          if (res.statusCode === 403) {
            const banMsg = res.data?.message || '您的账号已被管理员封禁，无法使用系统服务';
            that.handleBannedState(banMsg);
            const err = new Error(banMsg);
            err.code = 403;
            err.statusCode = 403;
            reject(err);
            return;
          }

          if (res.statusCode >= 400) {
            const errMsg = res.data?.message || `服务器错误(${res.statusCode})`;
            if (!silent) {
              wx.showToast({ title: errMsg, icon: 'none' });
            }
            const err = new Error(errMsg);
            err.statusCode = res.statusCode;
            reject(err);
            return;
          }

          const apiRes = res.data || {};
          if (apiRes.code === 0) {
            resolve(apiRes.data);
          } else {
            const errMsg = apiRes.message || '请求失败';
            if (!silent) {
              wx.showToast({ title: errMsg, icon: 'none' });
            }
            const err = new Error(errMsg);
            err.code = apiRes.code;
            reject(err);
          }
        },
        fail: (err) => {
          if (loading) wx.hideLoading();
          if (!silent) {
            wx.showToast({
              title: '网络请求失败，请检查网络连接',
              icon: 'none'
            });
          }
          reject(err);
        }
      });
    });
  },

  // 微信授权一键登录
  login: function (mockCode = '', canAutoSync) {
    const that = this;
    const doLogin = (code) => {
      if (canAutoSync && !canAutoSync()) return Promise.reject(new Error('首页已隐藏'));
      return that.request({
        url: '/api/user/login',
        method: 'POST',
        data: { code },
        loading: !canAutoSync,
        silent: Boolean(canAutoSync),
        loadingTitle: '正在登录...'
      }).then((data) => {
        wx.setStorageSync('token', data.token);
        wx.setStorageSync('userInfo', data.user);
        that.globalData.token = data.token;
        that.globalData.userInfo = data.user;
        return data.user;
      });
    };

    if (mockCode) {
      return doLogin(mockCode);
    }

    return new Promise((resolve, reject) => {
      wx.login({
        success: (res) => {
          if (res.code) {
            doLogin(res.code).then(resolve).catch(reject);
          } else {
            reject(new Error(res.errMsg || '获取微信Code失败'));
          }
        },
        fail: (err) => reject(err)
      });
    });
  }
});
