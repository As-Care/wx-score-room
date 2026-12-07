<template>
  <div class="page-layout">
    <div class="view-header">
      <h1 class="view-title">📊 大盘数据总览</h1>
      <a-button type="primary" size="medium" class="refresh-btn" @click="fetchStats" :loading="loading">
        <template #icon><IconRefresh /></template>
        刷新数据
      </a-button>
    </div>

    <!-- Stats Grid -->
    <a-row :gutter="20" class="stats-grid">
      <a-col :span="6">
        <div class="stat-card glass-panel gradient-blue">
          <div class="card-icon-wrapper">
            <IconUserGroup class="card-icon" />
          </div>
          <div class="stat-details">
            <span class="stat-label">总注册用户数</span>
            <span class="stat-value">{{ stats.total_users }}</span>
            <span class="stat-sub">今日新增 +{{ stats.today_users }}</span>
          </div>
        </div>
      </a-col>
      <a-col :span="6">
        <div class="stat-card glass-panel gradient-green">
          <div class="card-icon-wrapper">
            <IconDice class="card-icon" />
          </div>
          <div class="stat-details">
            <span class="stat-label">进行中活跃房间</span>
            <span class="stat-value">{{ stats.active_rooms }}</span>
            <span class="stat-sub">今日新建 +{{ stats.today_rooms }}</span>
          </div>
        </div>
      </a-col>
      <a-col :span="6">
        <div class="stat-card glass-panel gradient-purple">
          <div class="card-icon-wrapper">
            <IconHome class="card-icon" />
          </div>
          <div class="stat-details">
            <span class="stat-label">历史房间总数</span>
            <span class="stat-value">{{ stats.total_rooms }}</span>
            <span class="stat-sub">累计茶水 {{ formatScore(stats.total_tea_money) }} 分</span>
          </div>
        </div>
      </a-col>
      <a-col :span="6">
        <div class="stat-card glass-panel gradient-orange">
          <div class="card-icon-wrapper">
            <IconHistory class="card-icon" />
          </div>
          <div class="stat-details">
            <span class="stat-label">记账流水总笔数</span>
            <span class="stat-value">{{ stats.total_transactions }}</span>
            <span class="stat-sub">仅计入未撤销生效流水</span>
          </div>
        </div>
      </a-col>
    </a-row>

    <!-- 7-Day Activity Trend (ECharts) + Quick Actions -->
    <div class="dashboard-lower">
      <div class="trend-section glass-panel">
        <div class="trend-header">
          <div>
            <h3 class="trend-title">📈 近 7 天活跃趋势</h3>
            <p class="trend-subtitle">每日新建房间数与有效记账流水笔数</p>
          </div>
        </div>

        <a-spin :loading="loading" class="chart-spin">
          <div ref="chartRef" class="echarts-container"></div>
        </a-spin>
      </div>

      <div class="welcome-section glass-panel">
        <div class="welcome-content">
          <div class="welcome-text">
            <h2>👑 记账打牌管理控制台</h2>
            <p>支持实时查看房间对账、强制结算异常对局、管理用户状态以及动态下发小程序公告与维护模式。</p>
          </div>
          <div class="action-buttons">
            <a-button type="primary" size="large" class="action-btn" @click="$router.push('/dashboard/rooms')">
              <template #icon><IconHome /></template>
              管理房间
            </a-button>
            <a-button type="outline" size="large" class="action-btn" @click="$router.push('/dashboard/users')">
              <template #icon><IconUserGroup /></template>
              用户统计
            </a-button>
            <a-button type="outline" size="large" class="action-btn" @click="$router.push('/dashboard/settings')">
              <template #icon><IconSettings /></template>
              系统配置
            </a-button>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup>
import { nextTick, onBeforeUnmount, onMounted, reactive, ref } from 'vue';
import { Message } from '@arco-design/web-vue';
import * as echarts from 'echarts/core';
import { BarChart, LineChart } from 'echarts/charts';
import { GridComponent, LegendComponent, TooltipComponent } from 'echarts/components';
import { CanvasRenderer } from 'echarts/renderers';
import { apiRequest } from '../utils/request';
import { formatScore } from '../utils/format';

echarts.use([BarChart, LineChart, GridComponent, LegendComponent, TooltipComponent, CanvasRenderer]);

const loading = ref(false);
const chartRef = ref(null);
let chartInstance = null;
let resizeObserver = null;
let themeObserver = null;

const stats = reactive({
  total_users: 0,
  active_rooms: 0,
  total_rooms: 0,
  total_transactions: 0,
  today_users: 0,
  today_rooms: 0,
  total_tea_money: 0,
  recent_trend: []
});

const getThemePalette = () => {
  const isDark = document.body.getAttribute('arco-theme') === 'dark';
  return {
    textColor: isDark ? '#a0aec0' : '#64748b',
    axisLineColor: isDark ? 'rgba(255, 255, 255, 0.12)' : 'rgba(15, 23, 42, 0.08)',
    splitLineColor: isDark ? 'rgba(255, 255, 255, 0.07)' : 'rgba(15, 23, 42, 0.06)',
    tooltipBg: isDark ? 'rgba(24, 24, 28, 0.94)' : 'rgba(255, 255, 255, 0.96)',
    tooltipBorder: isDark ? 'rgba(255, 255, 255, 0.12)' : 'rgba(11, 155, 119, 0.18)',
    tooltipText: isDark ? '#f1f5f9' : '#1e293b'
  };
};

const buildChartOption = () => {
  const palette = getThemePalette();
  const trend = stats.recent_trend || [];
  const labels = trend.map((i) => i.label);
  const fullDays = trend.map((i) => i.day);
  const roomsData = trend.map((i) => i.rooms || 0);
  const txData = trend.map((i) => i.transactions || 0);

  return {
    animationDuration: 500,
    tooltip: {
      trigger: 'axis',
      axisPointer: {
        type: 'shadow',
        shadowStyle: {
          color: 'rgba(11, 155, 119, 0.06)'
        }
      },
      backgroundColor: palette.tooltipBg,
      borderColor: palette.tooltipBorder,
      borderWidth: 1,
      padding: [10, 14],
      textStyle: {
        color: palette.tooltipText,
        fontSize: 13
      },
      formatter: (params) => {
        if (!Array.isArray(params) || params.length === 0) return '';
        const idx = params[0].dataIndex;
        const dayTitle = fullDays[idx] || params[0].axisValue;
        const lines = params.map((p) => {
          const unit = p.seriesName === '新建房间' ? '个' : '笔';
          return `<div style="display:flex;align-items:center;justify-content:space-between;gap:18px;margin-top:4px;">
            <span>${p.marker}${p.seriesName}</span>
            <strong style="font-family:Outfit,monospace;">${p.value} ${unit}</strong>
          </div>`;
        });
        return `<div style="font-weight:700;margin-bottom:4px;">${dayTitle}</div>${lines.join('')}`;
      }
    },
    legend: {
      top: 0,
      left: 'center',
      icon: 'roundRect',
      itemWidth: 12,
      itemHeight: 8,
      itemGap: 20,
      textStyle: {
        color: palette.textColor,
        fontSize: 12
      }
    },
    grid: {
      left: 16,
      right: 16,
      top: 40,
      bottom: 8,
      containLabel: true
    },
    xAxis: {
      type: 'category',
      data: labels,
      axisLine: {
        lineStyle: { color: palette.axisLineColor }
      },
      axisTick: { show: false },
      axisLabel: {
        color: palette.textColor,
        fontSize: 12,
        fontFamily: 'Outfit, monospace',
        margin: 12
      }
    },
    yAxis: [
      {
        type: 'value',
        name: '房间数',
        min: 0,
        minInterval: 1,
        max: (v) => Math.max(v.max, 5),
        nameTextStyle: {
          color: palette.textColor,
          fontSize: 11,
          padding: [0, 0, 4, 0]
        },
        axisLabel: {
          color: palette.textColor,
          fontSize: 11
        },
        splitLine: {
          lineStyle: {
            color: palette.splitLineColor,
            type: 'dashed'
          }
        }
      },
      {
        type: 'value',
        name: '记账笔数',
        min: 0,
        minInterval: 1,
        max: (v) => Math.max(v.max, 5),
        nameTextStyle: {
          color: palette.textColor,
          fontSize: 11,
          padding: [0, 0, 4, 0]
        },
        axisLabel: {
          color: palette.textColor,
          fontSize: 11
        },
        splitLine: { show: false }
      }
    ],
    series: [
      {
        name: '新建房间',
        type: 'bar',
        yAxisIndex: 0,
        barMaxWidth: 32,
        data: roomsData,
        itemStyle: {
          borderRadius: [8, 8, 2, 2],
          color: new echarts.graphic.LinearGradient(0, 0, 0, 1, [
            { offset: 0, color: '#06d6a0' },
            { offset: 1, color: '#0b9b77' }
          ])
        }
      },
      {
        name: '记账笔数',
        type: 'line',
        yAxisIndex: 1,
        smooth: true,
        symbol: 'circle',
        symbolSize: 8,
        data: txData,
        lineStyle: {
          width: 3,
          color: '#0096c7'
        },
        itemStyle: {
          color: '#0096c7',
          borderWidth: 2,
          borderColor: '#ffffff'
        },
        areaStyle: {
          color: new echarts.graphic.LinearGradient(0, 0, 0, 1, [
            { offset: 0, color: 'rgba(0, 150, 199, 0.24)' },
            { offset: 1, color: 'rgba(0, 150, 199, 0.01)' }
          ])
        }
      }
    ]
  };
};

const renderChart = () => {
  if (!chartRef.value) return;
  if (!chartInstance) {
    chartInstance = echarts.init(chartRef.value);
  }
  chartInstance.setOption(buildChartOption(), true);
};

const fetchStats = async () => {
  loading.value = true;
  try {
    const data = await apiRequest('/api/admin/dashboard');
    Object.assign(stats, {
      total_users: data.total_users || 0,
      active_rooms: data.active_rooms || 0,
      total_rooms: data.total_rooms || 0,
      total_transactions: data.total_transactions || 0,
      today_users: data.today_users || 0,
      today_rooms: data.today_rooms || 0,
      total_tea_money: data.total_tea_money || 0,
      recent_trend: Array.isArray(data.recent_trend) ? data.recent_trend : []
    });
    await nextTick();
    renderChart();
  } catch (err) {
    Message.error(err.message || '获取大盘统计失败');
  } finally {
    loading.value = false;
  }
};

onMounted(() => {
  fetchStats();

  if (chartRef.value && typeof ResizeObserver !== 'undefined') {
    resizeObserver = new ResizeObserver(() => {
      if (chartInstance) chartInstance.resize();
    });
    resizeObserver.observe(chartRef.value);
  }

  themeObserver = new MutationObserver(() => {
    if (chartInstance) renderChart();
  });
  themeObserver.observe(document.body, {
    attributes: true,
    attributeFilter: ['arco-theme']
  });
});

onBeforeUnmount(() => {
  if (resizeObserver) {
    resizeObserver.disconnect();
    resizeObserver = null;
  }
  if (themeObserver) {
    themeObserver.disconnect();
    themeObserver = null;
  }
  if (chartInstance) {
    chartInstance.dispose();
    chartInstance = null;
  }
});
</script>

<style scoped>
.page-layout {
  height: 100%;
  display: flex;
  flex-direction: column;
  overflow-y: auto;
  overflow-x: hidden;
}

.view-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: 20px;
  flex-shrink: 0;
}

.view-title {
  margin: 0;
  font-size: 20px;
  font-weight: 700;
  color: #1a202c;
}

body[arco-theme='dark'] .view-title {
  color: #f5f5f5;
}

.refresh-btn {
  border-radius: 8px;
  font-weight: 600;
}

.stats-grid {
  margin-bottom: 20px;
  flex-shrink: 0;
}

.stat-card {
  padding: 20px 22px;
  border-radius: 16px;
  display: flex;
  align-items: center;
  gap: 18px;
  position: relative;
  overflow: hidden;
  height: 114px;
  box-sizing: border-box;
}

.card-icon-wrapper {
  width: 52px;
  height: 52px;
  border-radius: 12px;
  display: flex;
  justify-content: center;
  align-items: center;
  background: rgba(255, 255, 255, 0.25);
  box-shadow: 0 4px 10px rgba(0, 0, 0, 0.05);
  flex-shrink: 0;
}

.card-icon {
  font-size: 24px;
  color: #fff;
}

.stat-details {
  display: flex;
  flex-direction: column;
  min-width: 0;
}

.stat-label {
  font-size: 13px;
  font-weight: 500;
  color: rgba(255, 255, 255, 0.88);
  margin-bottom: 4px;
}

.stat-value {
  font-family: 'Outfit', sans-serif;
  font-size: 28px;
  font-weight: 800;
  color: #fff;
  line-height: 1.1;
}

.stat-sub {
  margin-top: 6px;
  font-size: 12px;
  color: rgba(255, 255, 255, 0.82);
}

.gradient-blue {
  background: linear-gradient(135deg, #0077b6 0%, #0096c7 100%) !important;
}

.gradient-green {
  background: linear-gradient(135deg, #0b9b77 0%, #10b981 100%) !important;
}

.gradient-purple {
  background: linear-gradient(135deg, #7209b7 0%, #9b5de5 100%) !important;
}

.gradient-orange {
  background: linear-gradient(135deg, #e36414 0%, #fb8b24 100%) !important;
}

.dashboard-lower {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  gap: 18px;
}

.trend-section {
  padding: 22px 24px 16px;
  border-radius: 16px;
  background: rgba(255, 255, 255, 0.65) !important;
  flex: 1;
  min-height: 290px;
  display: flex;
  flex-direction: column;
}

body[arco-theme='dark'] .trend-section {
  background: rgba(30, 30, 35, 0.45) !important;
}

.trend-header {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  margin-bottom: 6px;
  flex-shrink: 0;
}

.trend-title {
  margin: 0;
  font-size: 16px;
  font-weight: 700;
}

.trend-subtitle {
  margin: 4px 0 0;
  font-size: 12px;
  color: #718096;
}

body[arco-theme='dark'] .trend-subtitle {
  color: #a0aec0;
}

.chart-spin {
  flex: 1;
  min-height: 220px;
  width: 100%;
  display: flex;
}

:deep(.chart-spin .arco-spin-children) {
  width: 100%;
  height: 100%;
  display: flex;
}

.echarts-container {
  width: 100%;
  height: 100%;
  min-height: 220px;
}

.welcome-section {
  border-radius: 16px;
  display: flex;
  align-items: center;
  padding: 22px 28px;
  background: rgba(255, 255, 255, 0.6) !important;
  flex-shrink: 0;
}

body[arco-theme='dark'] .welcome-section {
  background: rgba(30, 30, 35, 0.4) !important;
}

.welcome-content {
  width: 100%;
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 24px;
  flex-wrap: wrap;
}

.welcome-text h2 {
  font-size: 19px;
  font-weight: 700;
  margin: 0 0 6px;
}

.welcome-text p {
  font-size: 13px;
  color: #4a5568;
  line-height: 1.6;
  margin: 0;
}

body[arco-theme='dark'] .welcome-text p {
  color: #a0aec0;
}

.action-buttons {
  display: flex;
  gap: 12px;
}

.action-btn {
  border-radius: 8px;
  font-weight: 600;
}
</style>
