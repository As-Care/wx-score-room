import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { RoomDO } from './do/RoomDO';
import { adminRoutes } from './routes/admin';
import { roomRoutes } from './routes/room';
import { userRoutes } from './routes/user';
import { autoSettleInactiveRooms, cleanupExpiredRooms } from './services/room';
import type { AppEnv, Bindings } from './types';
import { jsonErr } from './utils/response';

const app = new Hono<AppEnv>();

// 开启跨域，支持微信小程序、管理后台与本地联调
app.use(
  '/api/*',
  cors({
    origin: '*',
    allowMethods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
    allowHeaders: ['Content-Type', 'Authorization']
  })
);

// 健康检查
app.get('/api/health', (c) => c.json({ code: 0, message: 'ok', data: { status: 'healthy' } }));

// 挂载模块化路由
app.route('/', userRoutes);
app.route('/', roomRoutes);
app.route('/', adminRoutes);

// 兜底错误处理
app.onError((err, _c) => {
  console.error('[Unhandled Worker Error]', err);
  return jsonErr(500, '服务器内部错误');
});

export { RoomDO };

export default {
  fetch: app.fetch,

  // 定时任务：每 30 分钟清理超时单人无效房 + 自动结算 1 小时无活跃流水的房间
  async scheduled(_event: ScheduledEvent, env: Bindings, ctx: ExecutionContext) {
    ctx.waitUntil(
      (async () => {
        console.log('[Cron Cleanup] 开始执行定时清理与自动结算检测...');
        await cleanupExpiredRooms(env.DB).catch((e) => console.error('[Cron Cleanup] 清理失败:', e));
        await autoSettleInactiveRooms(env.DB, env.ROOM_DO);
        console.log('[Cron Cleanup] 定时任务执行完毕。');
      })()
    );
  }
};
