const { toCents } = require('../../shared/score');

function billSteps(rows) {
  const steps = [];
  for (const tx of rows) {
    if (tx.is_undone === 1) continue;
    const paid = toCents(tx.amount);
    steps.push([tx.from_user_id, tx.to_user_id, paid, paid - toCents(tx.tea_deducted)]);
  }
  return steps;
}

// 接口与本地账单都是倒序。只在新版本首次展开时还原每一局，配色和备注变化沿用原数据。
function buildTrend(version, players, steps) {
  const playerHistory = {};
  const balances = {};
  const rounds = ['R0'];
  for (const { user_id } of players) {
    playerHistory[user_id] = [0];
    balances[user_id] = 0;
  }
  for (let i = steps.length - 1; i >= 0; i--) {
    const [from, to, paid, received] = steps[i];
    if (balances[from] !== undefined) balances[from] -= paid;
    if (balances[to] !== undefined) balances[to] += received;
    rounds.push('R' + rounds.length);
    for (const { user_id } of players) playerHistory[user_id].push(balances[user_id] / 100);
  }
  return { version, playerHistory, rounds };
}

module.exports = (app, wx) => ({
  _trendVisible: function (version) {
    return !this._unloaded && this.data.roomStatus === 1 && this.data.isTrendExpanded &&
      this._billSnapshot?.version === version;
  },

  _readTrend: async function (snapshot) {
    const window = this._billWindow;
    if (!snapshot.stats.valid_count) return [];
    if (snapshot.legacyRows) return billSteps(snapshot.legacyRows);
    if (!snapshot.head.cursor) return billSteps(snapshot.head.rows);
    if (window?.scope === 0 && window.snapshot.version === snapshot.version && !window.cursor) {
      return billSteps(window.rows);
    }

    const steps = [];
    let cursor = null;
    let fallback = false;
    do {
      let page;
      if (!fallback) {
        let url = '/api/room/trend?room_id=' + this.data.roomId;
        if (cursor) url += '&cursor=' + encodeURIComponent(cursor);
        try {
          page = await app.request({ url, silent: true });
        } catch (err) {
          // 老服务端没有走势接口，复用已加载的首屏和原账单分页。
          if (cursor || err.statusCode !== 404) throw err;
          fallback = true;
          page = snapshot.head;
        }
      } else {
        page = await this._readBillPage(snapshot, 0, cursor);
      }
      if (!this._trendVisible(snapshot.version)) return null;
      if (page.version !== snapshot.version) {
        await this.pollRoomData();
        if (!this._trendVisible(snapshot.version)) return null;
        throw new Error('房间版本已变更');
      }
      steps.push(...(fallback ? billSteps(page.rows) : page.steps));
      cursor = fallback ? page.cursor : page.next_cursor;
    } while (cursor);
    if (steps.length !== snapshot.stats.valid_count) throw new Error('走势局数不完整');
    return steps;
  },

  drawTrendChart: async function () {
    const snapshot = this._billSnapshot;
    if (!snapshot || !this._trendVisible(snapshot.version) || !this.data.players.length) return;
    const version = snapshot.version;
    if (this._trend?.version !== version) {
      if (this._chartLoading === version) return;
      this._chartLoading = version;
      this.setData({ trendLoading: true });
      try {
        const steps = await this._readTrend(snapshot);
        if (!steps || !this._trendVisible(version)) return;
        this._trend = buildTrend(version, this.data.players, steps);
      } catch (err) {
        if (this._trendVisible(version)) {
          this.setData({ isTrendExpanded: false });
          wx.showToast({ title: '走势加载失败，请重试', icon: 'none' });
        }
        return;
      } finally {
        if (this._chartLoading === version) {
          this._chartLoading = null;
          if (!this._unloaded) this.setData({ trendLoading: false });
        }
      }
    }

    wx.nextTick(() => {
      if (!this._trendVisible(version)) return;
      const failed = () => {
        this._chartInitializing = false;
        if (this._unloaded) return;
        this.chartInstance?.dispose();
        this.chartInstance = null;
        this.setData({ isTrendExpanded: false, trendMounted: false });
        wx.showToast({ title: '走势绘制失败，请重试', icon: 'none' });
      };
      try {
        if (this.chartInstance) {
          this.chartInstance.setOption(this.getChartOption(), true);
          return;
        }
        if (this._chartInitializing) return;
        const chartComponent = this.selectComponent('#trendChartDom');
        if (!chartComponent) return failed();
        this._chartInitializing = true;
        chartComponent.init((canvas, width, height, dpr) => {
          this._chartInitializing = false;
          if (!this._trend || !this._trendVisible(this._trend.version)) return;
          if (!canvas) return failed();
          try {
            const echarts = require('../../components/ec-canvas/echarts');
            const chart = echarts.init(canvas, null, { width, height, devicePixelRatio: dpr });
            this.chartInstance = chart;
            canvas.setChart(chart);
            chart.setOption(this.getChartOption());
            return chart;
          } catch {
            failed();
          }
        });
      } catch {
        failed();
      }
    });
  },

  getChartOption: function () {
    const players = this.data.players;
    const { rounds, playerHistory } = this._trend;
    const lineColors = this.data.lineColors;

    const series = players.map((p, idx) => ({
      name: p.nickname,
      type: 'line',
      data: playerHistory[p.user_id],
      smooth: true,
      showSymbol: rounds.length <= 60,
      symbol: 'circle',
      symbolSize: 6,
      lineStyle: {
        width: 3,
        color: lineColors[idx % lineColors.length]
      },
      itemStyle: {
        color: lineColors[idx % lineColors.length]
      }
    }));

    const isDark = this.data.theme === 'dark';
    const axisTextColor = isDark ? '#8ea9a2' : '#809a96';
    const splitLineColor = isDark ? 'rgba(255, 255, 255, 0.08)' : '#eef3f1';

    return {
      animation: rounds.length <= 200,
      color: lineColors,
      tooltip: {
        trigger: 'axis',
        axisPointer: {
          type: 'line',
          lineStyle: {
            color: isDark ? '#4a6b63' : '#b2c4c1',
            width: 1,
            type: 'dashed'
          }
        },
        backgroundColor: isDark ? 'rgba(24, 36, 33, 0.96)' : 'rgba(255, 255, 255, 0.95)',
        textStyle: {
          color: isDark ? '#e6f1ee' : '#596c68',
          fontSize: 11
        },
        borderWidth: 0,
        extraCssText: 'box-shadow: 0 4rpx 20rpx rgba(11, 155, 119, 0.15); border-radius: 16rpx;'
      },
      legend: {
        data: players.map((p) => p.nickname),
        top: 5,
        left: 'center',
        itemWidth: 12,
        itemHeight: 8,
        textStyle: {
          color: axisTextColor,
          fontSize: 10,
          fontFamily: 'sans-serif'
        }
      },
      grid: {
        left: '4%',
        right: '5%',
        bottom: '5%',
        top: '22%',
        containLabel: true
      },
      xAxis: {
        type: 'category',
        boundaryGap: false,
        data: rounds,
        axisLine: {
          lineStyle: { color: splitLineColor }
        },
        axisLabel: {
          color: axisTextColor,
          fontSize: 10
        }
      },
      yAxis: {
        type: 'value',
        axisLine: { show: false },
        axisTick: { show: false },
        splitLine: {
          lineStyle: { color: splitLineColor }
        },
        axisLabel: {
          color: axisTextColor,
          fontSize: 10
        }
      },
      series
    };
  },

  toggleTrendChart: function () {
    const expand = !this.data.isTrendExpanded;
    this.setData({ isTrendExpanded: expand, trendMounted: true }, () => {
      if (expand) this.drawTrendChart();
    });
  }
});
