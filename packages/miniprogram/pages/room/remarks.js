const { sanitizeScore } = require('../../utils/format');

module.exports = (app, wx) => ({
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
      Object.assign(nextData, this.buildSettleReport(
        updatedPlayers,
        this.data.roomInfo?.accumulated_tea_money || 0,
        this.data.selectedTeaRecipientId
      ));
    }

    this.setData(nextData, () => {
      if (this.data.isTrendExpanded) this.drawTrendChart();
    });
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
  }
});
