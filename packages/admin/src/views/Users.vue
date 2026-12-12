<template>
  <div class="page-layout">
    <!-- View Header -->
    <div class="view-header">
      <h3 class="view-title">👥 用户统计</h3>
      <div class="view-search flex-row">
        <a-input
          v-model="query.nickname"
          placeholder="输入用户昵称搜索..."
          style="width: 240px; margin-right: 12px"
          allow-clear
          @press-enter="handleSearch"
        >
          <template #prefix><icon-search /></template>
        </a-input>
        <a-button type="primary" @click="handleSearch" class="btn-primary">查询</a-button>
        <a-button @click="handleReset" style="margin-left: 8px">重置</a-button>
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
          <a-table-column title="用户头像" :width="100">
            <template #cell="{ record }">
              <a-avatar v-if="record.avatar_url" :imageUrl="record.avatar_url" :size="36" class="user-avatar" />
              <a-avatar v-else :size="36" style="background-color: #b2c4c1" class="user-avatar">
                <template #icon><icon-user /></template>
              </a-avatar>
            </template>
          </a-table-column>
          <a-table-column title="微信昵称" data-index="nickname">
            <template #cell="{ record }">
              <span class="user-nickname">{{ record.nickname }}</span>
            </template>
          </a-table-column>
          <a-table-column title="已结算局数" data-index="total_games" :sortable="{ sortDirections: ['ascend', 'descend'], sorter: true }">
            <template #cell="{ record }">
              <span class="games-badge">{{ record.total_games }} 局</span>
            </template>
          </a-table-column>
          <a-table-column title="赢局数" data-index="won_games" :sortable="{ sortDirections: ['ascend', 'descend'], sorter: true }">
            <template #cell="{ record }">
              <span v-if="record.won_games > 0" class="win-color">+{{ record.won_games }} 局</span>
              <span v-else class="text-muted">0 局</span>
            </template>
          </a-table-column>
          <a-table-column title="输局数" data-index="lost_games" :sortable="{ sortDirections: ['ascend', 'descend'], sorter: true }">
            <template #cell="{ record }">
              <span v-if="record.lost_games > 0" class="loss-color">-{{ record.lost_games }} 局</span>
              <span v-else class="text-muted">0 局</span>
            </template>
          </a-table-column>
          <a-table-column title="胜率" data-index="win_rate" :sortable="{ sortDirections: ['ascend', 'descend'], sorter: true }">
            <template #cell="{ record }">
              <span class="win-rate-text">{{ getWinRate(record) }}</span>
            </template>
          </a-table-column>
          <a-table-column title="历史总积分" data-index="total_score" :sortable="{ sortDirections: ['ascend', 'descend'], sorter: true }">
            <template #cell="{ record }">
              <span :class="['total-score-badge', record.total_score > 0 ? 'score-win' : (record.total_score < 0 ? 'score-loss' : 'score-zero')]">
                {{ record.total_score > 0 ? '+' : '' }}{{ formatScore(record.total_score) }} 分
              </span>
            </template>
          </a-table-column>
          <a-table-column title="账号状态" :width="120">
            <template #cell="{ record }">
              <a-popconfirm
                :content="`确定要${record.status === 0 ? '解封' : '封禁'}用户「${record.nickname}」吗？`"
                position="tr"
                type="warning"
                @ok="handleStatusConfirm(record)"
              >
                <a-switch
                  :model-value="record.status !== 0"
                  type="round"
                  size="small"
                  :loading="record.statusLoading"
                  style="cursor: pointer"
                />
              </a-popconfirm>
            </template>
          </a-table-column>
          <a-table-column title="注册时间" :width="180">
            <template #cell="{ record }">
              <span class="time-text">{{ formatTime(record.created_at) }}</span>
            </template>
          </a-table-column>
          <a-table-column title="操作" :width="210">
            <template #cell="{ record }">
              <a-space :size="4">
                <a-button type="text" size="small" @click="openHistory(record)">
                  <template #icon><IconHistory /></template>
                  对账明细
                </a-button>
                <a-popconfirm
                  :content="`确认清空「${record.nickname}」（ID ${record.id}）的全部对局记录和积分？此操作无法恢复。`"
                  position="tr"
                  type="warning"
                  ok-text="确认清空"
                  :ok-button-props="{ status: 'danger' }"
                  @ok="clearGameHistory(record)"
                >
                  <a-button type="text" status="danger" size="small" :loading="record.clearing">
                    <template #icon><icon-delete /></template>
                    清空对局
                  </a-button>
                </a-popconfirm>
              </a-space>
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

    <!-- 对账历史弹窗 -->
    <a-modal
      v-model:visible="showHistoryModal"
      :title="`🔍 玩家「${selectedUser?.nickname || ''}」战绩对账单`"
      width="800px"
      :footer="false"
      class="custom-modal"
    >
      <a-spin :loading="historyLoading" style="width: 100%">
        <a-table :data="historyList" :pagination="{ pageSize: 8 }" size="medium">
          <template #columns>
            <a-table-column title="房间号" data-index="room_code">
              <template #cell="{ record }">
                <a-tooltip content="点击直达该房间对账详情抽屉" position="top">
                  <span class="room-code-tag room-code-link" @click="goToRoomDetail(record)">
                    {{ record.room_code }} ↗
                  </span>
                </a-tooltip>
              </template>
            </a-table-column>
            <a-table-column title="房主" data-index="owner_nickname">
              <template #cell="{ record }">
                <span>{{ record.owner_nickname || '已注销玩家' }}</span>
              </template>
            </a-table-column>
            <a-table-column title="在此房得分">
              <template #cell="{ record }">
                <span :class="['total-score-badge', record.score > 0 ? 'score-win' : (record.score < 0 ? 'score-loss' : 'score-zero')]">
                  {{ record.score > 0 ? '+' : '' }}{{ formatScore(record.score) }} 分
                </span>
              </template>
            </a-table-column>
            <a-table-column title="房间状态">
              <template #cell="{ record }">
                <a-tag :color="record.status === 1 ? 'gray' : 'green'" size="small">
                  {{ record.status === 1 ? '已结束' : '进行中' }}
                </a-tag>
              </template>
            </a-table-column>
            <a-table-column title="加入时间">
              <template #cell="{ record }">
                <span class="time-text">{{ formatTime(record.joined_at) }}</span>
              </template>
            </a-table-column>
          </template>
        </a-table>
      </a-spin>
    </a-modal>
  </div>
</template>

<script setup>
import { onMounted, reactive, ref } from 'vue';
import { useRouter } from 'vue-router';
import {
  Avatar as AAvatar,
  Button as AButton,
  Input as AInput,
  Modal as AModal,
  Pagination as APagination,
  Popconfirm as APopconfirm,
  Space as ASpace,
  Spin as ASpin,
  Switch as ASwitch,
  Table as ATable,
  TableColumn as ATableColumn,
  Tag as ATag,
  Tooltip as ATooltip,
  Message
} from '@arco-design/web-vue';
import { IconDelete, IconHistory, IconSearch, IconUser } from '@arco-design/web-vue/es/icon';
import '@arco-design/web-vue/es/avatar/style/css.js';
import '@arco-design/web-vue/es/button/style/css.js';
import '@arco-design/web-vue/es/input/style/css.js';
import '@arco-design/web-vue/es/modal/style/css.js';
import '@arco-design/web-vue/es/pagination/style/css.js';
import '@arco-design/web-vue/es/popconfirm/style/css.js';
import '@arco-design/web-vue/es/space/style/css.js';
import '@arco-design/web-vue/es/spin/style/css.js';
import '@arco-design/web-vue/es/switch/style/css.js';
import '@arco-design/web-vue/es/table/style/css.js';
import '@arco-design/web-vue/es/tag/style/css.js';
import '@arco-design/web-vue/es/tooltip/style/css.js';
import { apiRequest } from '../utils/request';
import { formatScore, formatTime } from '../utils/format';

const router = useRouter();

const list = ref([]);
const total = ref(0);
const loading = ref(false);

const showHistoryModal = ref(false);
const historyLoading = ref(false);
const historyList = ref([]);
const selectedUser = ref(null);

const query = reactive({
  nickname: '',
  sortField: '',
  sortOrder: ''
});

const pagination = reactive({
  page: 1,
  pageSize: 10
});

const openHistory = async (record) => {
  selectedUser.value = record;
  showHistoryModal.value = true;
  historyLoading.value = true;
  historyList.value = [];

  try {
    const data = await apiRequest('/api/admin/user/rooms', {
      params: { userId: record.id }
    });
    historyList.value = data || [];
  } catch (err) {
    Message.error(err.message || '获取战绩明细失败');
  } finally {
    historyLoading.value = false;
  }
};

const goToRoomDetail = (record) => {
  if (!record || !record.room_id) return;
  showHistoryModal.value = false;
  router.push({
    path: '/dashboard/rooms',
    query: {
      room_id: String(record.room_id),
      room_code: record.room_code || ''
    }
  });
};

const handleSearch = () => {
  pagination.page = 1;
  fetchUsers();
};

const handleReset = () => {
  query.nickname = '';
  query.sortField = '';
  query.sortOrder = '';
  pagination.page = 1;
  fetchUsers();
};

const handlePageChange = (page) => {
  pagination.page = page;
  fetchUsers();
};

const handleStatusConfirm = async (record) => {
  const currentStatus = record.status;
  const targetStatus = currentStatus === 0 ? 1 : 0;

  record.status = targetStatus;
  record.statusLoading = true;

  try {
    await apiRequest('/api/admin/user/status', {
      method: 'POST',
      body: {
        userId: record.id,
        status: targetStatus
      }
    });
    Message.success(
      targetStatus === 0
        ? `用户「${record.nickname}」已被成功封禁`
        : `用户「${record.nickname}」已解除封禁，恢复正常`
    );
  } catch (err) {
    record.status = currentStatus;
    Message.error(err.message || '修改状态失败');
  } finally {
    record.statusLoading = false;
  }
};

const clearGameHistory = async (record) => {
  if (record.clearing) return;
  record.clearing = true;
  try {
    const { cleared_records } = await apiRequest('/api/admin/user/game-history', {
      method: 'DELETE',
      params: { userId: record.id }
    });
    if (cleared_records) {
      Message.success(`已清空「${record.nickname}」的对局记录和积分`);
    } else {
      Message.info(`「${record.nickname}」的对局记录已经为空`);
    }
    await fetchUsers();
  } catch (err) {
    Message.error(err.message || '清空用户对局失败');
  } finally {
    record.clearing = false;
  }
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
  fetchUsers();
};

const fetchUsers = async () => {
  loading.value = true;
  try {
    const data = await apiRequest('/api/admin/users', {
      params: {
        page: pagination.page,
        pageSize: pagination.pageSize,
        nickname: query.nickname.trim(),
        sortField: query.sortField,
        sortOrder: query.sortOrder
      }
    });
    list.value = (data.list || []).map((u) => ({
      ...u,
      statusLoading: false,
      win_rate: u.total_games > 0 ? parseFloat(((u.won_games / u.total_games) * 100).toFixed(1)) : 0
    }));
    total.value = data.total || 0;
  } catch (err) {
    Message.error(err.message || '获取用户列表失败');
  } finally {
    loading.value = false;
  }
};

const getWinRate = (record) => {
  if (!record.total_games) return '0.0%';
  return `${((record.won_games / record.total_games) * 100).toFixed(1)}%`;
};

onMounted(() => {
  fetchUsers();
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

.user-avatar {
  border: 2px solid rgba(11, 155, 119, 0.2);
  box-shadow: 0 4px 8px rgba(0, 0, 0, 0.05);
}

.user-nickname {
  font-weight: 600;
  color: #2d3748;
}

body[arco-theme='dark'] .user-nickname {
  color: #e2e8f0;
}

.games-badge {
  font-weight: 600;
  background: rgba(0, 150, 199, 0.05);
  color: #0096c7;
  padding: 3px 8px;
  border-radius: 6px;
  font-size: 13px;
}

.win-color {
  color: #0b9b77;
  font-weight: 600;
}

.loss-color {
  color: #e53e3e;
  font-weight: 600;
}

.win-rate-text {
  font-family: 'Outfit', monospace;
  font-weight: 600;
  font-size: 14px;
  color: #2d3748;
}

body[arco-theme='dark'] .win-rate-text {
  color: #e2e8f0;
}

.total-score-badge {
  font-family: 'Outfit', monospace;
  font-weight: 700;
  padding: 4px 10px;
  border-radius: 8px;
  font-size: 13px;
}

.score-win {
  color: #0b9b77;
  background: rgba(11, 155, 119, 0.08);
}

.score-loss {
  color: #e53e3e;
  background: rgba(229, 62, 62, 0.08);
}

.score-zero {
  color: #718096;
  background: rgba(113, 128, 150, 0.08);
}

.text-muted {
  font-size: 13px;
  color: #a0aec0;
}

.time-text {
  font-size: 12px;
  color: #718096;
}

.pagination-container {
  display: flex;
  justify-content: flex-end;
  flex-shrink: 0;
}

.room-code-tag {
  font-family: 'Outfit', monospace;
  font-weight: 700;
  color: #4a5568;
  background: rgba(74, 85, 104, 0.08);
  padding: 3px 8px;
  border-radius: 6px;
  font-size: 13px;
}

body[arco-theme='dark'] .room-code-tag {
  color: #cbd5e0;
  background: rgba(203, 213, 224, 0.12);
}

.room-code-link {
  cursor: pointer;
  color: #0b9b77 !important;
  background: rgba(11, 155, 119, 0.1) !important;
  transition: all 0.2s ease;
}

.room-code-link:hover {
  background: rgba(11, 155, 119, 0.18) !important;
  text-decoration: underline;
}
</style>
