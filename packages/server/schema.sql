-- 1. 用户表
CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    openid TEXT UNIQUE NOT NULL,       -- 微信用户的唯一标识
    nickname TEXT NOT NULL,            -- 昵称
    avatar_url TEXT,                   -- 头像链接
    status INTEGER DEFAULT 1,          -- 账号状态 (0: 禁用, 1: 正常)
    is_guest INTEGER DEFAULT 0,        -- 是否为房内虚拟/游客牌友 (0: 真实微信用户, 1: 游客)
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

-- 小程序会话，公开用户标识与登录凭证独立存储
CREATE TABLE IF NOT EXISTS user_sessions (
    token_hash TEXT PRIMARY KEY NOT NULL,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_user_sessions_expiry ON user_sessions(expires_at);

-- 2. 房间表
CREATE TABLE IF NOT EXISTS rooms (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    room_code TEXT UNIQUE NOT NULL,    -- 6位随机字母数字房间号 (例如 "A9K3M7")
    owner_id INTEGER NOT NULL,         -- 房主 (关联 users.id)
    total_tea_money REAL DEFAULT 0,    -- 总茶水钱上限金额
    tea_money_per_tx REAL DEFAULT 0,   -- 每笔交易扣除的茶水钱或百分比
    tea_mode INTEGER DEFAULT 0,        -- 茶水扣除方式 (0: 固定金额, 1: 百分比)
    accumulated_tea_money REAL DEFAULT 0, -- 当前已收取的茶水钱总数
    version INTEGER DEFAULT 1,         -- 房间版本号 (每次状态变动自增 1)
    status INTEGER DEFAULT 0,          -- 房间状态 (0: 进行中, 1: 已结算/结束)
    -- NULL 表示旧房，继续按流水统计。新房从零开始随记分、撤销原子更新。
    bill_count INTEGER,
    valid_bill_count INTEGER,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (owner_id) REFERENCES users(id)
);

-- 3. 房间成员关联表
CREATE TABLE IF NOT EXISTS room_users (
    room_id INTEGER NOT NULL,
    user_id INTEGER NOT NULL,
    score REAL DEFAULT 0,              -- 玩家在该房间内的当前积分
    -- 参与的有效笔数及收支（0.01 分为单位）
    bill_count INTEGER,
    income_cents INTEGER,
    expense_cents INTEGER,
    joined_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    has_viewed_settle INTEGER DEFAULT 0, -- 是否已查看结算单 (0: 否, 1: 是)
    PRIMARY KEY (room_id, user_id),
    FOREIGN KEY (room_id) REFERENCES rooms(id),
    FOREIGN KEY (user_id) REFERENCES users(id)
);

-- 4. 记分交易流水表
CREATE TABLE IF NOT EXISTS transactions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    room_id INTEGER NOT NULL,
    from_user_id INTEGER NOT NULL,     -- 付分人 (扣分的人)
    to_user_id INTEGER NOT NULL,       -- 得分人 (加分的人，0 表示茶水金库)
    amount REAL NOT NULL,              -- 本次记分的原始额度
    tea_deducted REAL DEFAULT 0,       -- 本次交易实际扣除的茶水钱
    is_undone INTEGER DEFAULT 0,       -- 是否已撤销 (0: 正常, 1: 已撤销)
    request_id TEXT,                   -- 小程序为同一笔记分及其重试共用的编号
    request_actor_id INTEGER,          -- 实际提交记分的用户（可代虚拟牌友记分）
    request_payload TEXT,              -- 归一化的原始请求，用于识别编号冲突
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (room_id) REFERENCES rooms(id),
    FOREIGN KEY (from_user_id) REFERENCES users(id),
    FOREIGN KEY (to_user_id) REFERENCES users(id)
);

-- 5. 系统全局配置表
CREATE TABLE IF NOT EXISTS system_configs (
    key TEXT PRIMARY KEY,
    value TEXT
);

-- 6. 个人好友备注表（仅对设置者本人可见，关联真实微信用户）
CREATE TABLE IF NOT EXISTS user_remarks (
    owner_user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    target_user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    remark TEXT NOT NULL,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (owner_user_id, target_user_id)
);

-- 常用查询索引
CREATE INDEX IF NOT EXISTS idx_user_remarks_owner ON user_remarks(owner_user_id);
CREATE INDEX IF NOT EXISTS idx_rooms_owner_status ON rooms(owner_id, status);
CREATE INDEX IF NOT EXISTS idx_rooms_status_created ON rooms(status, created_at);
CREATE INDEX IF NOT EXISTS idx_tx_room_undone ON transactions(room_id, is_undone);
CREATE INDEX IF NOT EXISTS idx_tx_room_created_id ON transactions(room_id, created_at DESC, id DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_tx_score_request ON transactions(room_id, request_actor_id, request_id) WHERE request_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_room_users_user_score ON room_users(user_id, score);
CREATE INDEX IF NOT EXISTS idx_transactions_from ON transactions(from_user_id);
CREATE INDEX IF NOT EXISTS idx_transactions_to ON transactions(to_user_id);
CREATE INDEX IF NOT EXISTS idx_transactions_actor ON transactions(request_actor_id) WHERE request_actor_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_tx_valid_room_time ON transactions(room_id, created_at DESC, id DESC) WHERE is_undone = 0;
CREATE INDEX IF NOT EXISTS idx_tx_valid_time ON transactions(created_at) WHERE is_undone = 0;
CREATE INDEX IF NOT EXISTS idx_rooms_created ON rooms(created_at);
CREATE INDEX IF NOT EXISTS idx_real_users_created ON users(created_at) WHERE id > 0 AND COALESCE(is_guest, 0) = 0;
CREATE INDEX IF NOT EXISTS idx_rooms_active_id ON rooms(id) WHERE status = 0;
