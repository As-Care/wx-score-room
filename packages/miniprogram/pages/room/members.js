const { uploadAvatarFile } = require('../../utils/upload');

module.exports = (app, wx) => ({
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
          this.stopDurationTimer();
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
  }
});
