const { sanitizeScore } = require('../../utils/format');
const { calculateSettleSchemes, rankPlayers } = require('../../shared/score');

function sharedPlayerName(player) {
  const nickname = player.raw_nickname || player.nickname;
  return player.remark ? `${nickname}（${player.remark}）` : nickname;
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

module.exports = (app, wx) => ({
  buildSettleReport,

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

  showSettleReportPage: function (players) {
    this.setData({
      ...buildSettleReport(players, this.data.roomInfo.accumulated_tea_money, this.data.selectedTeaRecipientId),
      showSettleReport: true
    });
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
