<template>
  <div class="page-layout">
    <!-- View Header -->
    <div class="view-header">
      <h3 class="view-title">🏠 房间列表</h3>
      <div class="view-search flex-row">
        <a-select
          v-model="query.status"
          placeholder="房间状态"
          allow-clear
          style="width: 130px; margin-right: 12px"
          @change="handleSearch"
        >
          <a-option value="0">进行中</a-option>
          <a-option value="1">已结算</a-option>
        </a-select>
        <a-input
          v-model="query.room_code"
          placeholder="输入房间号搜索..."
          style="width: 220px; margin-right: 12px"
          allow-clear
          @press-enter="handleSearch"
        >
          <template #prefix><icon-search /></template>
        </a-input>
        <a-button type="primary" @click="handleSearch" class="btn-primary">查询</a-button>
        <a-button @click="handleReset" style="margin-left: 8px">重置</a-button>
        <a-button status="warning" type="outline" style="margin-left: 12px" :loading="cleanupLoading" @click="confirmCleanupExpired">
          <template #icon><icon-delete /></template>
          清理过期房间
        </a-button>
      </div>
    </div>

    <!-- Table Container -->
    <div class="table-container">
      <a-table
        :data="list"
        :loading="loading"
        :pagination="false"
        :bordered="false"
        class="custom-table"
        @change="handleTableChange"
      >
        <template #columns>
          <a-table-column title="ID" data-index="id" :width="70" />
          <a-table-column title="房间号" data-index="room_code">
            <template #cell="{ record }">
              <span class="room-code-tag">{{ record.room_code }}</span>
            </template>
          </a-table-column>
          <a-table-column title="当前状态" data-index="status">
            <template #cell="{ record }">
              <a-tag :color="record.status === 1 ? 'red' : 'green'" class="status-tag">
                {{ record.status === 1 ? '🔴 已结算' : '🟢 进行中' }}
              </a-tag>
            </template>
          </a-table-column>
          <a-table-column title="创建人 (房主)" data-index="owner_nickname">
            <template #cell="{ record }">
              <span>{{ record.owner_nickname || '未知用户' }}</span>
            </template>
          </a-table-column>
          <a-table-column title="在房人数" data-index="player_count">
            <template #cell="{ record }">
              <a-badge status="processing" :text="`${record.player_count} 人`" />
            </template>
          </a-table-column>
          <a-table-column title="茶水金库统计">
            <template #cell="{ record }">
              <div v-if="record.total_tea_money > 0">
                <div class="tea-info">
                  累计收取: <span class="tea-num">{{ formatScore(record.accumulated_tea_money) }}</span> / {{ formatScore(record.total_tea_money) }} 分
                </div>
                <div class="tea-sub">
                  模式: {{ record.tea_mode === 1 ? '比例扣除' : '固定额度' }} ({{ formatScore(record.tea_money_per_tx) }}{{ record.tea_mode === 1 ? '%' : '分' }}/笔)
                </div>
              </div>
              <span v-else class="text-muted">未开启</span>
            </template>
          </a-table-column>
          <a-table-column title="最大赢家" data-index="max_winner_score" :sortable="{ sortDirections: ['ascend', 'descend'], sorter: true }">
            <template #cell="{ record }">
              <span v-if="record.max_winner_name" class="win-color">
                👑 {{ record.max_winner_name }} (+{{ formatScore(record.max_winner_score) }}分)
              </span>
              <span v-else class="text-muted">—</span>
            </template>
          </a-table-column>
          <a-table-column title="最大输家" data-index="max_loser_score" :sortable="{ sortDirections: ['ascend', 'descend'], sorter: true }">
            <template #cell="{ record }">
              <span v-if="record.max_loser_name" class="loss-color">
                💸 {{ record.max_loser_name }} ({{ formatScore(record.max_loser_score) }}分)
              </span>
              <span v-else class="text-muted">—</span>
            </template>
          </a-table-column>
          <a-table-column title="创建时间" data-index="created_at">
            <template #cell="{ record }">
              <span>{{ formatTime(record.created_at) }}</span>
            </template>
          </a-table-column>
          <a-table-column title="操作" :width="150" align="center">
            <template #cell="{ record }">
              <div class="action-group">
                <a-tooltip content="查看对账单" position="top">
                  <a-button type="outline" shape="circle" size="small" @click="showTransactions(record)" class="action-btn">
                    <template #icon><icon-list /></template>
                  </a-button>
                </a-tooltip>
                <a-tooltip v-if="record.status === 0" content="强制结算该房间" position="top">
                  <a-popconfirm
                    :content="`确认强制结算房间 [${record.room_code}] 吗？结算后将锁定分数并推送给在线玩家。`"
                    position="br"
                    type="warning"
                    @ok="handleForceSettle(record)"
                  >
                    <a-button type="outline" status="warning" shape="circle" size="small" :loading="record.settleLoading">
                      <template #icon><icon-check-circle /></template>
                    </a-button>
                  </a-popconfirm>
                </a-tooltip>
                <a-tooltip :content="requiresSettlement(record) ? '进行中的房间已有多人或有效流水，请先强制结算' : '删除房间'" position="top">
                  <a-popconfirm
                    content="确认删除该房间的所有数据（包含流水、玩家战绩和总积分）吗？此操作无法恢复。"
                    position="br"
                    type="warning"
                    @ok="handleDeleteRoom(record)"
                  >
                    <a-button
                      type="outline"
                      status="danger"
                      shape="circle"
                      size="small"
                      class="delete-btn"
                      :loading="record.deleteLoading"
                      :disabled="requiresSettlement(record)"
                    >
                      <template #icon><icon-delete /></template>
                    </a-button>
                  </a-popconfirm>
                </a-tooltip>
              </div>
            </template>
          </a-table-column>
        </template>
      </a-table>
    </div>

    <!-- Pagination -->
    <div class="pagination-container">
      <a-pagination
        v-model:current="pagination.page"
        v-model:page-size="pagination.pageSize"
        :total="total"
        show-total
        show-jumper
        @change="handlePageChange"
      />
    </div>

    <!-- Room Detail Drawer (积分榜 + 极简结算方案 + 记账流水 + 导出 CSV) -->
    <a-drawer
      v-model:visible="drawerVisible"
      :width="drawerWidth"
      :footer="false"
      unmount-on-close
      class="room-detail-drawer"
    >
      <template #title>
        <div class="drawer-title-row">
          <span>📜 房间 [{{ selectedRoomCode }}] 对账详情</span>
          <a-tag v-if="detailRoom" :color="detailRoom.status === 1 ? 'red' : 'green'" size="small" style="margin-left: 10px">
            {{ detailRoom.status === 1 ? '已结算' : '进行中' }}
          </a-tag>
          <a-button
            v-if="!txLoading && detailRoom"
            type="primary"
            size="small"
            style="margin-left: auto; margin-right: 18px"
            @click="handleExportCsv"
          >
            <template #icon><icon-download /></template>
            导出 CSV
          </a-button>
        </div>
      </template>

      <div v-if="txLoading" class="modal-loading flex-center">
        <a-spin :size="36" />
      </div>
      <div v-else class="drawer-body">
        <!-- 概览信息条 -->
        <div v-if="detailRoom" class="detail-meta-bar">
          <div class="meta-chip">房主：<strong>{{ detailRoom.owner_nickname }}</strong></div>
          <div class="meta-chip">人数：<strong>{{ detailPlayers.length }} 人</strong></div>
          <div class="meta-chip">有效笔数：<strong>{{ validTxCount }} 笔</strong></div>
          <div class="meta-chip">
            茶水：
            <strong v-if="detailRoom.total_tea_money > 0">
              {{ formatScore(detailRoom.accumulated_tea_money) }} / {{ formatScore(detailRoom.total_tea_money) }} 分
            </strong>
            <span v-else class="text-muted">未开启</span>
          </div>
          <div class="meta-chip">创建：<span>{{ formatTime(detailRoom.created_at) }}</span></div>
        </div>

        <!-- 顶部双栏：玩家积分榜 + 极简结算方案 -->
        <div class="detail-top-grid">
          <!-- 1. 玩家积分榜 -->
          <div class="detail-card">
            <div class="detail-card-header">
              <span class="detail-card-title">🏆 玩家积分榜</span>
              <span class="detail-card-sub">按当前 / 最终得分排序</span>
            </div>
            <div v-if="detailPlayers.length > 0" class="scoreboard-list">
              <div v-for="(p, idx) in detailPlayers" :key="p.user_id" class="scoreboard-row">
                <div class="scoreboard-left">
                  <span :class="['rank-pill', idx === 0 ? 'rank-1' : idx === 1 ? 'rank-2' : idx === 2 ? 'rank-3' : '']">
                    {{ idx + 1 }}
                  </span>
                  <span class="player-name">{{ p.nickname }}</span>
                  <a-tag v-if="detailRoom && p.user_id === detailRoom.owner_id" color="gold" size="small">房主</a-tag>
                  <a-tag v-if="p.is_guest === 1" color="purple" size="small">虚拟牌友</a-tag>
                </div>
                <span :class="['scoreboard-score', p.score > 0 ? 'win-color' : p.score < 0 ? 'loss-color' : 'zero-color']">
                  {{ p.score > 0 ? '+' : '' }}{{ formatScore(p.score) }} 分
                </span>
              </div>
            </div>
            <a-empty v-else description="暂无玩家数据" />
          </div>

          <!-- 2. 极简结算方案 -->
          <div class="detail-card">
            <div class="detail-card-header">
              <span class="detail-card-title">⚖️ 极简结算方案</span>
              <div v-if="detailRoom && detailRoom.accumulated_tea_money > 0" class="tea-recipient-select">
                <span class="tea-select-label">茶水代收：</span>
                <a-select
                  v-model="selectedTeaRecipientId"
                  size="mini"
                  style="width: 130px"
                  placeholder="不结算"
                  allow-clear
                >
                  <a-option v-for="p in detailPlayers" :key="p.user_id" :value="p.user_id">
                    {{ p.nickname }}
                  </a-option>
                </a-select>
              </div>
            </div>
            <div v-if="settleSchemes.length > 0" class="scheme-list">
              <div v-for="(s, idx) in settleSchemes" :key="idx" class="scheme-row">
                <div class="scheme-flow">
                  <span class="scheme-from">{{ s.from }}</span>
                  <span class="tx-arrow">➔</span>
                  <span class="scheme-to">{{ s.to }}</span>
                </div>
                <span class="scheme-amount">{{ formatScore(s.amount) }} 分</span>
              </div>
            </div>
            <div v-else class="empty-scheme">
              <span class="text-muted">当前各方分值已平账，无需转账</span>
            </div>
          </div>
        </div>

        <details v-if="ledgerAudit" class="detail-card audit-card" :open="ledgerAudit.mismatch_count > 0">
          <summary>
            <span class="detail-card-title">账目校验</span>
            <a-tag :color="ledgerAudit.mismatch_count ? 'red' : 'green'" size="small">
              {{ ledgerAudit.mismatch_count ? ledgerAudit.mismatch_count + ' 项差异' : '全部一致' }}
            </a-tag>
          </summary>
          <div class="audit-table-scroll">
            <table class="audit-table">
              <thead>
                <tr><th scope="col">核对项</th><th scope="col">当前记录</th><th scope="col">有效流水复算</th><th scope="col">差额（记录 − 复算）</th><th scope="col">流水</th></tr>
              </thead>
              <tbody>
                <tr v-for="row in ledgerAudit.rows" :key="row.user_id">
                  <th scope="row">
                    {{ row.nickname }}
                    <span class="detail-card-sub">{{ row.user_id === 0 ? '系统' : '#' + row.user_id }}</span>
                  </th>
                  <td>{{ row.recorded === null ? '缺少成员记录' : formatScore(row.recorded) }}</td>
                  <td>{{ formatScore(row.expected) }}</td>
                  <td :class="{ 'loss-color': row.difference !== 0 }">
                    {{ row.difference === null ? '无法比对' : (row.difference > 0 ? '+' : '') + formatScore(row.difference) }}
                  </td>
                  <td><a-button type="text" size="mini" @click="showRelatedTransactions(row)">查看</a-button></td>
                </tr>
              </tbody>
            </table>
          </div>
        </details>

        <!-- 记账流水明细 -->
        <div ref="transactionSection" class="detail-card" style="margin-top: 16px">
          <div class="detail-card-header">
            <span class="detail-card-title">📜 记账流水明细</span>
            <span class="detail-card-sub">共 {{ visibleTransactions.length }} 条记录</span>
          </div>
          <div v-if="auditFilter" class="audit-filter">
            {{ auditFilter.nickname }}{{ auditFilter.user_id ? ' #' + auditFilter.user_id : '' }} · 关联流水（含已撤销）
            <a-button type="text" size="mini" @click="auditFilter = null">查看全部</a-button>
          </div>
          <a-table :data="visibleTransactions" :pagination="false" :bordered="false" class="modal-table">
            <template #columns>
              <a-table-column title="流水号 / 局数" data-index="round_name" :width="118">
                <template #cell="{ record }">
                  <span class="detail-card-sub">#{{ record.id }} </span>
                  <span :class="['round-badge', { 'round-undone': record.is_undone === 1 }]">{{ record.round_name }}</span>
                </template>
              </a-table-column>
              <a-table-column title="出分人 (扣分)" :width="130">
                <template #cell="{ record }">
                  <span :class="{ 'undone-text': record.is_undone === 1 }">{{ record.from_nickname }}</span>
                </template>
              </a-table-column>
              <a-table-column title="方向" :width="60">
                <template #cell>
                  <span class="tx-arrow">➔</span>
                </template>
              </a-table-column>
              <a-table-column title="得分人 (加分)" :width="130">
                <template #cell="{ record }">
                  <span :class="{ 'undone-text': record.is_undone === 1 }">{{ record.to_nickname }}</span>
                </template>
              </a-table-column>
              <a-table-column title="分值" :width="100">
                <template #cell="{ record }">
                  <span :class="['score-val', record.is_undone === 1 ? 'undone-text' : 'score-active']">{{ formatScore(record.amount) }} 分</span>
                </template>
              </a-table-column>
              <a-table-column title="已扣茶水" :width="100">
                <template #cell="{ record }">
                  <span :class="{ 'undone-text': record.is_undone === 1 }">{{ record.tea_deducted > 0 ? formatScore(record.tea_deducted) + ' 分' : '—' }}</span>
                </template>
              </a-table-column>
              <a-table-column title="状态" :width="90">
                <template #cell="{ record }">
                  <a-tag :color="record.is_undone === 1 ? 'gray' : 'green'">
                    {{ record.is_undone === 1 ? '已撤销' : '生效中' }}
                  </a-tag>
                </template>
              </a-table-column>
              <a-table-column title="记账时间" :width="160">
                <template #cell="{ record }">
                  <span class="time-text">{{ formatTime(record.created_at) }}</span>
                </template>
              </a-table-column>
            </template>
            <template #empty><a-empty :description="auditFilter ? '没有关联流水' : '该房间暂无记分记录'" /></template>
          </a-table>
        </div>
      </div>
    </a-drawer>
  </div>
</template>

<script setup>
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import {
  Badge as ABadge,
  Button as AButton,
  Drawer as ADrawer,
  Empty as AEmpty,
  Input as AInput,
  Option as AOption,
  Pagination as APagination,
  Popconfirm as APopconfirm,
  Select as ASelect,
  Spin as ASpin,
  Table as ATable,
  TableColumn as ATableColumn,
  Tag as ATag,
  Tooltip as ATooltip,
  Message,
  Modal
} from '@arco-design/web-vue';
import { IconCheckCircle, IconDelete, IconDownload, IconList, IconSearch } from '@arco-design/web-vue/es/icon';
import '@arco-design/web-vue/es/badge/style/css.js';
import '@arco-design/web-vue/es/button/style/css.js';
import '@arco-design/web-vue/es/drawer/style/css.js';
import '@arco-design/web-vue/es/empty/style/css.js';
import '@arco-design/web-vue/es/input/style/css.js';
import '@arco-design/web-vue/es/modal/style/css.js';
import '@arco-design/web-vue/es/pagination/style/css.js';
import '@arco-design/web-vue/es/popconfirm/style/css.js';
import '@arco-design/web-vue/es/select/style/css.js';
import '@arco-design/web-vue/es/spin/style/css.js';
import '@arco-design/web-vue/es/table/style/css.js';
import '@arco-design/web-vue/es/tag/style/css.js';
import '@arco-design/web-vue/es/tooltip/style/css.js';
import { apiRequest } from '../utils/request';
import { formatScore, formatTime } from '../utils/format';
import { calculateSettleSchemes } from '../utils/settle';

const route = useRoute();
const router = useRouter();

const calcDrawerWidth = () => {
  if (typeof window === 'undefined') return 920;
  return Math.min(920, Math.max(320, Math.floor(window.innerWidth * 0.94)));
};

const drawerWidth = ref(calcDrawerWidth());
const handleWindowResize = () => {
  drawerWidth.value = calcDrawerWidth();
};

const list = ref([]);
const total = ref(0);
const loading = ref(false);
const cleanupLoading = ref(false);

const query = reactive({
  room_code: '',
  status: '',
  sortField: '',
  sortOrder: ''
});

const pagination = reactive({
  page: 1,
  pageSize: 10
});

const handleSearch = () => {
  pagination.page = 1;
  fetchRooms();
};

const handleReset = () => {
  query.room_code = '';
  query.status = '';
  query.sortField = '';
  query.sortOrder = '';
  pagination.page = 1;
  fetchRooms();
};

const handlePageChange = (page) => {
  pagination.page = page;
  fetchRooms();
};

const handleTableChange = (_data, extra) => {
  if (extra && extra.sorter) {
    query.sortField = extra.sorter.field || '';
    query.sortOrder = extra.sorter.direction || '';
  } else {
    query.sortField = '';
    query.sortOrder = '';
  }
  pagination.page = 1;
  fetchRooms();
};

const fetchRooms = async () => {
  loading.value = true;
  try {
    const data = await apiRequest('/api/admin/rooms', {
      params: {
        page: pagination.page,
        pageSize: pagination.pageSize,
        room_code: query.room_code.trim(),
        status: query.status,
        sortField: query.sortField,
        sortOrder: query.sortOrder
      }
    });
    list.value = (data.list || []).map((r) => ({
      ...r,
      deleteLoading: false,
      settleLoading: false
    }));
    total.value = data.total || 0;
  } catch (err) {
    Message.error(err.message || '获取房间列表失败');
  } finally {
    loading.value = false;
  }
};

const drawerVisible = ref(false);
const txLoading = ref(false);
const detailRoom = ref(null);
const detailPlayers = ref([]);
const transactions = ref([]);
const ledgerAudit = ref(null);
const auditFilter = ref(null);
const transactionSection = ref(null);
const selectedRoomCode = ref('');
const selectedTeaRecipientId = ref(undefined);
const requiresSettlement = (room) => room.status === 0 && (room.player_count > 1 || room.has_valid_tx === 1);

const visibleTransactions = computed(() => {
  if (!auditFilter.value) return transactions.value;
  const userId = auditFilter.value.user_id;
  if (userId === 0) {
    return transactions.value.filter((tx) => tx.to_user_id === 0 || tx.tea_deducted > 0);
  }
  return transactions.value.filter((tx) => tx.from_user_id === userId || tx.to_user_id === userId);
});

const showRelatedTransactions = async (row) => {
  auditFilter.value = row;
  await nextTick();
  transactionSection.value?.scrollIntoView({ block: 'start' });
};

const validTxCount = computed(() => transactions.value.filter((t) => t.is_undone !== 1).length);

const settleSchemes = computed(() => {
  if (!detailRoom.value) return [];
  const recipientId =
    selectedTeaRecipientId.value === undefined || selectedTeaRecipientId.value === ''
      ? null
      : selectedTeaRecipientId.value;
  return calculateSettleSchemes(detailPlayers.value, detailRoom.value.accumulated_tea_money, recipientId);
});

let detailRequest = 0;
const showTransactions = async (room) => {
  const requestId = ++detailRequest;
  selectedRoomCode.value = room.room_code;
  drawerVisible.value = true;
  txLoading.value = true;
  detailRoom.value = null;
  detailPlayers.value = [];
  transactions.value = [];
  ledgerAudit.value = null;
  auditFilter.value = null;
  selectedTeaRecipientId.value = undefined;

  try {
    const detail = await apiRequest('/api/admin/room/detail', {
      params: { room_id: room.id }
    });
    if (requestId !== detailRequest) return;
    detailRoom.value = detail.room || room;
    selectedRoomCode.value = detailRoom.value.room_code;
    detailPlayers.value = detail.players || [];
    ledgerAudit.value = detail.audit || null;

    // 与小程序一致：按时间正序给生效流水分配局数 R1, R2...，已撤销显示 —
    const formatted = (detail.transactions || []).map((t) => ({ ...t }));
    let roundCounter = 0;
    for (let i = formatted.length - 1; i >= 0; i--) {
      if (formatted[i].is_undone !== 1) {
        roundCounter++;
        formatted[i].round_name = `R${roundCounter}`;
      } else {
        formatted[i].round_name = '—';
      }
    }
    transactions.value = formatted;
  } catch (err) {
    if (requestId === detailRequest) Message.error(err.message || '获取房间详情失败');
  } finally {
    if (requestId === detailRequest) txLoading.value = false;
  }
};

const escapeCsv = (val) => {
  const str = String(val ?? '');
  if (str.includes(',') || str.includes('"') || str.includes('\n')) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
};

const handleExportCsv = () => {
  if (!detailRoom.value) return;
  const r = detailRoom.value;
  const rows = [];

  rows.push(['房间对账单导出']);
  rows.push(['房间号', r.room_code, '状态', r.status === 1 ? '已结算' : '进行中', '房主', r.owner_nickname || '']);
  rows.push(['创建时间', formatTime(r.created_at), '累计茶水', formatScore(r.accumulated_tea_money), '总茶水上限', formatScore(r.total_tea_money)]);
  rows.push([]);

  rows.push(['【玩家积分榜】']);
  rows.push(['排名', '昵称', '身份', '得分']);
  detailPlayers.value.forEach((p, idx) => {
    const role = p.user_id === r.owner_id ? '房主' : p.is_guest === 1 ? '虚拟牌友' : '玩家';
    rows.push([idx + 1, p.nickname, role, formatScore(p.score)]);
  });
  rows.push([]);

  rows.push(['【极简结算方案】']);
  if (settleSchemes.value.length > 0) {
    rows.push(['出分方', '收分方', '分值']);
    settleSchemes.value.forEach((s) => {
      rows.push([s.from, s.to, formatScore(s.amount)]);
    });
  } else {
    rows.push(['当前各方已平账，无需转账']);
  }
  rows.push([]);

  rows.push(['【记账流水明细】']);
  rows.push(['局数', '出分人', '得分人', '分值', '扣除茶水', '状态', '记账时间']);
  transactions.value.forEach((t) => {
    rows.push([
      t.round_name,
      t.from_nickname,
      t.to_nickname,
      formatScore(t.amount),
      t.tea_deducted > 0 ? formatScore(t.tea_deducted) : '0',
      t.is_undone === 1 ? '已撤销' : '生效中',
      formatTime(t.created_at)
    ]);
  });

  const csvContent = '\uFEFF' + rows.map((line) => line.map(escapeCsv).join(',')).join('\r\n');
  const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = `房间_${r.room_code}_对账单.csv`;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
  Message.success('CSV 对账单已导出');
};

const handleForceSettle = async (room) => {
  room.settleLoading = true;
  try {
    await apiRequest('/api/admin/room/settle', {
      method: 'POST',
      body: { room_id: room.id }
    });
    Message.success(`房间 [${room.room_code}] 已强制结算`);
    fetchRooms();
  } catch (err) {
    Message.error(err.message || '强制结算失败');
  } finally {
    room.settleLoading = false;
  }
};

const confirmCleanupExpired = () => {
  Modal.confirm({
    title: '确认清理过期房间',
    content: '将删除已超时、人数不超过 1 人且没有有效流水的进行中房间及其关联记录。确认清理？',
    okText: '确认清理',
    cancelText: '取消',
    okButtonProps: { status: 'warning' },
    onBeforeOk: async () => {
      cleanupLoading.value = true;
      try {
        const data = await apiRequest('/api/admin/rooms/cleanup', {
          method: 'POST'
        });
        const count = data?.deleted_count || 0;
        if (count > 0) {
          Message.success(`已成功清理 ${count} 个过期房间`);
          fetchRooms();
        } else {
          Message.info('当前没有需要清理的过期房间');
        }
        return true;
      } catch (err) {
        Message.error(err.message || '清理过期房间失败');
        return false;
      } finally {
        cleanupLoading.value = false;
      }
    }
  });
};

const handleDeleteRoom = async (room) => {
  room.deleteLoading = true;
  try {
    await apiRequest('/api/admin/room', {
      method: 'DELETE',
      params: { room_id: room.id }
    });
    Message.success('房间及其关联的所有数据已成功彻底删除！');
    fetchRooms();
  } catch (err) {
    Message.error(err.message || '删除房间失败');
    room.deleteLoading = false;
  }
};

const openDrawerFromRouteQuery = () => {
  const qRoomId = parseInt(String(route.query.room_id || ''), 10);
  if (!Number.isInteger(qRoomId) || qRoomId <= 0) return;
  const qRoomCode = String(route.query.room_code || `#${qRoomId}`);
  showTransactions({ id: qRoomId, room_code: qRoomCode });
  router.replace({ path: '/dashboard/rooms' });
};

watch(
  () => route.query.room_id,
  () => {
    openDrawerFromRouteQuery();
  }
);

onMounted(() => {
  window.addEventListener('resize', handleWindowResize);
  fetchRooms();
  openDrawerFromRouteQuery();
});

onBeforeUnmount(() => {
  window.removeEventListener('resize', handleWindowResize);
});
</script>

<style scoped>
.page-layout {
  height: 100%;
  display: flex;
  flex-direction: column;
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

.view-search {
  display: flex;
  align-items: center;
}

.table-container {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  margin-bottom: 20px;
}

.room-code-tag {
  font-family: 'Outfit', monospace;
  font-weight: 700;
  font-size: 14px;
  color: #0b9b77;
  background: rgba(11, 155, 119, 0.08);
  padding: 4px 10px;
  border-radius: 8px;
}

.status-tag {
  font-weight: 600;
  border-radius: 6px;
}

.tea-info {
  font-size: 13px;
  color: #2d3748;
}

body[arco-theme='dark'] .tea-info {
  color: #e2e8f0;
}

.tea-num {
  font-weight: 700;
  color: #0b9b77;
}

.tea-sub {
  font-size: 11px;
  color: #a0aec0;
  margin-top: 2px;
}

.text-muted {
  font-size: 12px;
  color: #a0aec0;
}

.action-group {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
}

.action-btn {
  border-color: #0b9b77 !important;
  color: #0b9b77 !important;
  font-weight: 500;
  border-radius: 8px;
}

.action-btn:hover {
  background: rgba(11, 155, 119, 0.05) !important;
}

.pagination-container {
  display: flex;
  justify-content: flex-end;
  flex-shrink: 0;
}

.modal-loading {
  height: 200px;
  display: flex;
  justify-content: center;
  align-items: center;
}

.round-badge {
  font-family: 'Outfit', monospace;
  font-weight: 700;
  font-size: 12px;
  color: #0096c7;
  background: rgba(0, 150, 199, 0.08);
  padding: 2px 6px;
  border-radius: 6px;
}

.round-undone {
  color: #a0aec0;
  background: rgba(160, 174, 192, 0.12);
}

.tx-arrow {
  color: #809a96;
  font-weight: bold;
}

.score-val {
  font-weight: 700;
}

.score-active {
  color: #e53e3e;
}

.undone-text {
  text-decoration: line-through;
  color: #a0aec0 !important;
}

.time-text {
  font-size: 12px;
  color: #718096;
}

body[arco-theme='dark'] .time-text {
  color: #a0aec0;
}

.audit-card {
  margin-top: 16px;
}

.audit-card summary {
  cursor: pointer;
}

.audit-card summary .detail-card-title {
  margin-right: 8px;
}

.audit-table-scroll {
  margin-top: 12px;
  overflow-x: auto;
}

.audit-table {
  width: 100%;
  border-collapse: collapse;
  font-variant-numeric: tabular-nums;
}

.audit-table th,
.audit-table td {
  padding: 8px;
  border-bottom: 1px solid var(--color-neutral-3);
  text-align: right;
  white-space: nowrap;
}

.audit-table th:first-child {
  text-align: left;
}

.audit-filter {
  margin-bottom: 8px;
  color: var(--color-text-2);
}

.win-color {
  color: #0b9b77;
  font-weight: 600;
}

.loss-color {
  color: #e53e3e;
  font-weight: 600;
}

:deep(.modal-table .arco-table-th-title),
:deep(.modal-table .arco-table-cell) {
  white-space: nowrap !important;
}

.drawer-title-row {
  display: flex;
  align-items: center;
  width: 100%;
  font-weight: 700;
}

.drawer-body {
  padding-bottom: 24px;
}

.detail-meta-bar {
  display: flex;
  flex-wrap: wrap;
  gap: 12px 20px;
  padding: 12px 16px;
  border-radius: 10px;
  background: rgba(11, 155, 119, 0.06);
  border: 1px solid rgba(11, 155, 119, 0.14);
  margin-bottom: 16px;
  font-size: 13px;
}

.detail-top-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 16px;
}

@media (max-width: 768px) {
  .detail-top-grid {
    grid-template-columns: 1fr;
  }
}

.detail-card {
  border: 1px solid var(--color-neutral-3, #e5e6eb);
  border-radius: 12px;
  padding: 14px 16px;
  background: var(--color-bg-2, #fff);
}

.detail-card-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 12px;
}

.detail-card-title {
  font-size: 15px;
  font-weight: 700;
}

.detail-card-sub {
  font-size: 12px;
  color: #86909c;
}

.scoreboard-list,
.scheme-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.scoreboard-row,
.scheme-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 8px 10px;
  border-radius: 8px;
  background: var(--color-fill-1, #f7f8fa);
}

.scoreboard-left {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.rank-pill {
  width: 22px;
  height: 22px;
  border-radius: 50%;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-size: 12px;
  font-weight: 700;
  background: #e5e6eb;
  color: #4e5969;
  flex-shrink: 0;
}

.rank-pill.rank-1 {
  background: linear-gradient(135deg, #ffd700, #ffa500);
  color: #fff;
}

.rank-pill.rank-2 {
  background: linear-gradient(135deg, #d9d9d9, #a6a6a6);
  color: #fff;
}

.rank-pill.rank-3 {
  background: linear-gradient(135deg, #e8a87c, #c38d9e);
  color: #fff;
}

.player-name {
  font-weight: 600;
  font-size: 13px;
}

.scoreboard-score {
  font-weight: 700;
  font-size: 14px;
}

.zero-color {
  color: #86909c;
}

.tea-recipient-select {
  display: flex;
  align-items: center;
  gap: 6px;
}

.tea-select-label {
  font-size: 12px;
  color: #86909c;
}

.scheme-flow {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 13px;
  font-weight: 600;
}

.scheme-from {
  color: #e53e3e;
}

.scheme-to {
  color: #0b9b77;
}

.scheme-amount {
  font-weight: 700;
  color: #165dff;
  font-size: 14px;
}

.empty-scheme {
  padding: 28px 0;
  text-align: center;
}
</style>
