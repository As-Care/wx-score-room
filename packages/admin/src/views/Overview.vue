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
        </div>

        <a-spin :loading="loading" class="chart-spin">
          <ActivityChart :days="stats.recent_trend" />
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
import { onMounted, reactive, ref } from 'vue';
import {
  Button as AButton,
  Col as ACol,
  Row as ARow,
  Spin as ASpin,
  Message
} from '@arco-design/web-vue';
import { IconDice, IconHistory, IconHome, IconRefresh, IconSettings, IconUserGroup } from '@arco-design/web-vue/es/icon';
import '@arco-design/web-vue/es/button/style/css.js';
import '@arco-design/web-vue/es/grid/style/css.js';
import '@arco-design/web-vue/es/spin/style/css.js';
import ActivityChart from '../components/ActivityChart.vue';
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

onMounted(fetchStats);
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
