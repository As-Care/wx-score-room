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

    <!-- 7-Day Activity Trend + Quick Actions -->
    <div class="dashboard-lower">
      <div class="trend-section glass-panel">
        <div class="trend-header">
          <div>
            <h3 class="trend-title">📈 近 7 天活跃趋势</h3>
            <p class="trend-subtitle">每日新建房间数与有效记账流水笔数</p>
          </div>
          <div class="trend-legend">
            <span class="legend-item"><i class="dot dot-room"></i>新建房间</span>
            <span class="legend-item"><i class="dot dot-tx"></i>记账笔数</span>
          </div>
        </div>

        <div class="trend-chart" v-if="stats.recent_trend.length > 0">
          <div class="trend-col" v-for="item in stats.recent_trend" :key="item.day">
            <div class="bar-group">
              <a-tooltip :content="`${item.day} 新建房间：${item.rooms} 个`">
                <div class="bar bar-room" :style="{ height: getBarHeight(item.rooms, maxRooms) }">
                  <span class="bar-val" v-if="item.rooms > 0">{{ item.rooms }}</span>
                </div>
              </a-tooltip>
              <a-tooltip :content="`${item.day} 记账流水：${item.transactions} 笔`">
                <div class="bar bar-tx" :style="{ height: getBarHeight(item.transactions, maxTxs) }">
                  <span class="bar-val" v-if="item.transactions > 0">{{ item.transactions }}</span>
                </div>
              </a-tooltip>
            </div>
            <span class="trend-day-label">{{ item.label }}</span>
          </div>
        </div>
        <div v-else class="trend-empty">
          <a-empty description="暂无近 7 天活跃数据" />
        </div>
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
import { computed, onMounted, reactive, ref } from 'vue';
import { Message } from '@arco-design/web-vue';
import { apiRequest } from '../utils/request';
import { formatScore } from '../utils/format';

const loading = ref(false);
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

const maxRooms = computed(() => Math.max(1, ...stats.recent_trend.map((i) => i.rooms || 0)));
const maxTxs = computed(() => Math.max(1, ...stats.recent_trend.map((i) => i.transactions || 0)));

const getBarHeight = (val, maxVal) => {
  if (!val || val <= 0) return '6px';
  const pct = Math.max(12, Math.round((val / maxVal) * 100));
  return `${pct}%`;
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
  } catch (err) {
    Message.error(err.message || '获取大盘统计失败');
  } finally {
    loading.value = false;
  }
};

onMounted(() => {
  fetchStats();
});
</script>

<style scoped>
.page-layout {
  height: 100%;
  display: flex;
  flex-direction: column;
  overflow-y: auto;
}

.view-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: 24px;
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
  height: 116px;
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
  gap: 20px;
}

.trend-section {
  padding: 24px;
  border-radius: 16px;
  background: rgba(255, 255, 255, 0.65) !important;
  flex: 1;
  min-height: 240px;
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
  margin-bottom: 18px;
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

.trend-legend {
  display: flex;
  gap: 16px;
  font-size: 12px;
  color: #4a5568;
}

body[arco-theme='dark'] .trend-legend {
  color: #cbd5e0;
}

.legend-item {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

.dot {
  width: 10px;
  height: 10px;
  border-radius: 3px;
  display: inline-block;
}

.dot-room {
  background: linear-gradient(180deg, #06d6a0 0%, #0b9b77 100%);
}

.dot-tx {
  background: linear-gradient(180deg, #38bdf8 0%, #0077b6 100%);
}

.trend-chart {
  flex: 1;
  display: grid;
  grid-template-columns: repeat(7, 1fr);
  gap: 14px;
  align-items: end;
  padding-top: 24px;
}

.trend-col {
  height: 100%;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: flex-end;
}

.bar-group {
  height: 150px;
  width: 100%;
  display: flex;
  align-items: flex-end;
  justify-content: center;
  gap: 8px;
}

.bar {
  width: 24px;
  border-radius: 6px 6px 2px 2px;
  position: relative;
  transition: height 0.35s ease;
  cursor: pointer;
}

.bar-room {
  background: linear-gradient(180deg, #06d6a0 0%, #0b9b77 100%);
}

.bar-tx {
  background: linear-gradient(180deg, #38bdf8 0%, #0077b6 100%);
}

.bar-val {
  position: absolute;
  top: -20px;
  left: 50%;
  transform: translateX(-50%);
  font-size: 11px;
  font-weight: 700;
  color: #4a5568;
  white-space: nowrap;
}

body[arco-theme='dark'] .bar-val {
  color: #cbd5e0;
}

.trend-day-label {
  margin-top: 10px;
  font-size: 12px;
  color: #718096;
  font-family: 'Outfit', monospace;
}

body[arco-theme='dark'] .trend-day-label {
  color: #a0aec0;
}

.trend-empty {
  flex: 1;
  display: flex;
  align-items: center;
  justify-content: center;
}

.welcome-section {
  border-radius: 16px;
  display: flex;
  align-items: center;
  padding: 24px 32px;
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
  font-size: 20px;
  font-weight: 700;
  margin: 0 0 8px;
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
