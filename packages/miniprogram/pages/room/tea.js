module.exports = (app, wx) => ({
  showTeaPopup: function () {
    this.setData({
      showTeaModal: true,
      inputTotalTea: this.data.roomInfo.total_tea_money || '',
      inputPerTxTea: this.data.roomInfo.tea_money_per_tx || '',
      inputTeaMode: this.data.roomInfo.tea_mode || 0
    });
  },

  onCloseTeaPopup: function () {
    this.setData({
      showTeaModal: false,
      keyboardHeight: 0
    });
  },

  _normalizeDecimalInput: function (rawVal) {
    let val = String(rawVal || '').replace(/[^\d.]/g, '');
    const parts = val.split('.');
    if (parts.length > 2) {
      val = parts[0] + '.' + parts.slice(1).join('');
    }
    if (parts[1] && parts[1].length > 2) {
      val = parts[0] + '.' + parts[1].substring(0, 2);
    }
    return val;
  },

  onTotalTeaChange: function (e) {
    this.setData({ inputTotalTea: this._normalizeDecimalInput(e.detail) });
  },

  changeTeaMode: function (e) {
    const mode = parseInt(e.currentTarget.dataset.mode, 10);
    this.setData({
      inputTeaMode: mode,
      inputPerTxTea: ''
    });
  },

  onPerTxTeaChange: function (e) {
    this.setData({ inputPerTxTea: this._normalizeDecimalInput(e.detail) });
  },

  submitTeaConfig: function () {
    if (this._submitting) return;
    const totalStr = String(this.data.inputTotalTea).trim();
    const perStr = String(this.data.inputPerTxTea).trim();
    const mode = this.data.inputTeaMode;

    if (totalStr !== '' && (!/^\d+(\.\d+)?$/.test(totalStr) || parseFloat(totalStr) <= 0)) {
      wx.showToast({ title: '总茶水费必须是正数', icon: 'none' });
      return;
    }
    if (perStr !== '' && (!/^\d+(\.\d+)?$/.test(perStr) || parseFloat(perStr) <= 0)) {
      wx.showToast({ title: '每笔扣除必须是正数', icon: 'none' });
      return;
    }

    const total = totalStr === '' ? 0 : parseFloat(totalStr);
    const per = perStr === '' ? 0 : parseFloat(perStr);

    if (mode === 0 && per > total && total > 0) {
      wx.showToast({ title: '每笔扣除不能大于总茶水费', icon: 'none' });
      return;
    }
    if (mode === 1 && per > 100) {
      wx.showToast({ title: '百分比不能超过100%', icon: 'none' });
      return;
    }

    this._submitting = true;
    app.request({
      url: '/api/room/set-tea',
      method: 'POST',
      data: {
        room_id: this.data.roomId,
        total_tea_money: total,
        tea_money_per_tx: per,
        tea_mode: mode
      },
      loading: true,
      loadingTitle: '正在保存配置...'
    }).then(() => {
      this.setData({ showTeaModal: false });
      wx.showToast({ title: '茶水规则已更新', icon: 'success', duration: 800 });
    }).catch(() => {}).finally(() => {
      this._submitting = false;
    });
  }
});
