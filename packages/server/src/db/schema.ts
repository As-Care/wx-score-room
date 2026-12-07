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
    'ALTER TABLE users ADD COLUMN is_guest INTEGER DEFAULT 0'
  ];

  for (const sql of alterStatements) {
    try {
      await db.prepare(sql).run();
    } catch {
      // 列已存在时忽略
    }
  }

  const ddlStatements = [
    `CREATE TABLE IF NOT EXISTS system_configs (
      key TEXT PRIMARY KEY,
      value TEXT
    )`,
    'CREATE INDEX IF NOT EXISTS idx_rooms_owner_status ON rooms(owner_id, status)',
    'CREATE INDEX IF NOT EXISTS idx_rooms_status_created ON rooms(status, created_at)',
    'CREATE INDEX IF NOT EXISTS idx_tx_room_undone ON transactions(room_id, is_undone)',
    'CREATE INDEX IF NOT EXISTS idx_room_users_user_score ON room_users(user_id, score)',
    'CREATE INDEX IF NOT EXISTS idx_transactions_from ON transactions(from_user_id)',
    'CREATE INDEX IF NOT EXISTS idx_transactions_to ON transactions(to_user_id)'
  ];

  try {
    await db.batch(ddlStatements.map((sql) => db.prepare(sql)));
  } catch (err) {
    console.error('[ensureSchema] 执行索引或表初始化失败:', err);
  }

  schemaEnsured = true;
}
