const ensuredDbs = new WeakSet<D1Database>();
const inFlightEnsure = new WeakMap<D1Database, Promise<void>>();

const REQUIRED_ALTERS: Array<{ table: string; column: string; sql: string }> = [
  { table: 'rooms', column: 'tea_mode', sql: 'ALTER TABLE rooms ADD COLUMN tea_mode INTEGER DEFAULT 0' },
  { table: 'room_users', column: 'has_viewed_settle', sql: 'ALTER TABLE room_users ADD COLUMN has_viewed_settle INTEGER DEFAULT 0' },
  { table: 'users', column: 'status', sql: 'ALTER TABLE users ADD COLUMN status INTEGER DEFAULT 1' },
  { table: 'users', column: 'is_guest', sql: 'ALTER TABLE users ADD COLUMN is_guest INTEGER DEFAULT 0' },
  { table: 'transactions', column: 'request_id', sql: 'ALTER TABLE transactions ADD COLUMN request_id TEXT' },
  { table: 'transactions', column: 'request_actor_id', sql: 'ALTER TABLE transactions ADD COLUMN request_actor_id INTEGER' },
  { table: 'transactions', column: 'request_payload', sql: 'ALTER TABLE transactions ADD COLUMN request_payload TEXT' }
];

const DDL_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS user_sessions (
    token_hash TEXT PRIMARY KEY NOT NULL,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at INTEGER NOT NULL
  )`,
  'CREATE INDEX IF NOT EXISTS idx_user_sessions_expiry ON user_sessions(expires_at)',
  `CREATE TABLE IF NOT EXISTS system_configs (
    key TEXT PRIMARY KEY,
    value TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS user_remarks (
    owner_user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    target_user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    remark TEXT NOT NULL,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (owner_user_id, target_user_id)
  )`,
  'CREATE INDEX IF NOT EXISTS idx_user_remarks_owner ON user_remarks(owner_user_id)',
  'CREATE INDEX IF NOT EXISTS idx_rooms_owner_status ON rooms(owner_id, status)',
  'CREATE INDEX IF NOT EXISTS idx_rooms_status_created ON rooms(status, created_at)',
  'CREATE INDEX IF NOT EXISTS idx_tx_room_undone ON transactions(room_id, is_undone)',
  'CREATE INDEX IF NOT EXISTS idx_tx_room_created_id ON transactions(room_id, created_at DESC, id DESC)',
  'CREATE UNIQUE INDEX IF NOT EXISTS idx_tx_score_request ON transactions(room_id, request_actor_id, request_id) WHERE request_id IS NOT NULL',
  'CREATE INDEX IF NOT EXISTS idx_room_users_user_score ON room_users(user_id, score)',
  'CREATE INDEX IF NOT EXISTS idx_transactions_from ON transactions(from_user_id)',
  'CREATE INDEX IF NOT EXISTS idx_transactions_to ON transactions(to_user_id)',
  'CREATE INDEX IF NOT EXISTS idx_transactions_actor ON transactions(request_actor_id) WHERE request_actor_id IS NOT NULL'
];

async function runEnsureSchema(db: D1Database): Promise<void> {
  // 1 次只读批量探针检查存量库是否已完备，避免每次 Worker 冷启动串行发 8 次 DDL 往返
  const [tablesRes, roomsCols, ruCols, usersCols, txCols, idxRes] = await db.batch<{ name: string }>([
    db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('user_sessions', 'system_configs', 'user_remarks')"),
    db.prepare('PRAGMA table_info(rooms)'),
    db.prepare('PRAGMA table_info(room_users)'),
    db.prepare('PRAGMA table_info(users)'),
    db.prepare('PRAGMA table_info(transactions)'),
    db.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'index' AND name IN ('idx_user_sessions_expiry', 'idx_tx_score_request', 'idx_transactions_actor', 'idx_user_remarks_owner')"
    )
  ]);

  const colMap: Record<string, Set<string>> = {
    rooms: new Set((roomsCols.results || []).map((r) => r.name)),
    room_users: new Set((ruCols.results || []).map((r) => r.name)),
    users: new Set((usersCols.results || []).map((r) => r.name)),
    transactions: new Set((txCols.results || []).map((r) => r.name))
  };

  const missingAlters = REQUIRED_ALTERS.filter((item) => !colMap[item.table]?.has(item.column));
  const hasAllTables = (tablesRes.results || []).length >= 3;
  const hasKeyIndexes = (idxRes.results || []).length >= 4;

  if (missingAlters.length === 0 && hasAllTables && hasKeyIndexes) {
    ensuredDbs.add(db);
    return;
  }

  for (const item of missingAlters) {
    try {
      await db.prepare(item.sql).run();
    } catch (err) {
      // 其他错误要在下次请求重试，不能把部分迁移的库标记为就绪。
      if (!(err instanceof Error) || !err.message.includes('duplicate column name')) throw err;
    }
  }

  try {
    await db.batch(DDL_STATEMENTS.map((sql) => db.prepare(sql)));
  } catch (err) {
    console.error('[ensureSchema] 执行索引或表初始化失败:', err);
    throw err;
  }

  ensuredDbs.add(db);
}

/**
 * 确保线上存量 D1 数据库具备所有增量字段、配置表与查询索引（冷启动单次探针 + 并发去重）
 */
export async function ensureSchema(db: D1Database): Promise<void> {
  if (ensuredDbs.has(db)) return;

  let pending = inFlightEnsure.get(db);
  if (!pending) {
    pending = runEnsureSchema(db).finally(() => {
      inFlightEnsure.delete(db);
    });
    inFlightEnsure.set(db, pending);
  }
  return pending;
}
