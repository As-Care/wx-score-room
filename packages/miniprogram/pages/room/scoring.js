const { roundScore: sanitizeScore, calculateScorePreview } = require('../../shared/score');

const pendingScores = new Map();

function readPendingScore(wx, key) {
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

module.exports = (app, wx) => ({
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
    this.setData(calculateScorePreview(scoreInput, this.data.roomInfo || {}, deductTea));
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
    const entry = key ? readPendingScore(wx, key) : null;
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
    if (readPendingScore(wx, key)?.body.request_id !== entry.body.request_id) return;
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

  onQuickScoreTap: function (e) {
    const val = e.currentTarget.dataset.val;
    this.setData({ inputScore: val });
    this.updateScorePreview(val, this.data.deductTeaChecked);
  }
});
