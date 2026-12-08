let schemaEnsured = false;

/**
 * 确保线上存量 D1 数据库具备所有增量字段、配置表与查询索引（仅在 Worker 冷启动首次执行）
 */
export async function ensureSchema(db: D1Database): Promise<void> {
  if (schemaEnsured) return;

  const alterStatements = [
    'ALTER TABLE rooms ADD COLUMN tea_mode INTEGER DEFAULT 0',
    'ALTER TABLE room_users ADD COLUMN has_viewed_settle INTEGER DEFAULT 0',
    'ALTER TABLE users ADD COLUMN status INTEGER DEFAULT 1',
    'ALTER TABLE users ADD COLUMN is_guest INTEGER DEFAULT 0',
    'ALTER TABLE transactions ADD COLUMN request_id TEXT',
    'ALTER TABLE transactions ADD COLUMN request_actor_id INTEGER',
    'ALTER TABLE transactions ADD COLUMN request_payload TEXT'
  ];

  for (const sql of alterStatements) {
    try {
      await db.prepare(sql).run();
    } catch (err) {
      // 其他错误要在下次请求重试，不能把部分迁移的库标记为就绪。
      if (!(err instanceof Error) || !err.message.includes('duplicate column name')) throw err;
    }
  }

  const ddlStatements = [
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

  try {
    await db.batch(ddlStatements.map((sql) => db.prepare(sql)));
  } catch (err) {
    console.error('[ensureSchema] 执行索引或表初始化失败:', err);
    throw err;
  }

  schemaEnsured = true;
}
