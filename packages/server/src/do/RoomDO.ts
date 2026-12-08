import type { Bindings } from '../types';
import { fetchRoomState } from '../services/room';

/**
 * Durable Object 房间实时网关类（基于 WebSocket Hibernation API 节省计算时长）
 */
export class RoomDO implements DurableObject {
  state: DurableObjectState;

  db: D1Database;

  constructor(state: DurableObjectState, env: Bindings) {
    this.state = state;
    this.db = env.DB;
  }

  getOnlineUserIds(excludeSocket?: WebSocket): number[] {
    const websockets = this.state.getWebSockets();
    const idsSet = new Set<number>();

    for (const ws of websockets) {
      if (ws === excludeSocket || ws.readyState === 2 || ws.readyState === 3) {
        continue;
      }
      const tags = this.state.getTags(ws);
      if (tags && tags.length > 0) {
        const id = Number(tags.find(tag => /^\d+$/.test(tag)));
        if (!Number.isNaN(id) && id > 0) {
          idsSet.add(id);
        }
      }
    }
    return Array.from(idsSet);
  }

  broadcastOnlineStatus(excludeSocket?: WebSocket): void {
    const onlineIds = this.getOnlineUserIds(excludeSocket);
    const content = JSON.stringify({
      type: 'online_status',
      onlineUserIds: onlineIds
    });

    for (const ws of this.state.getWebSockets()) {
      if (ws === excludeSocket || ws.readyState === 2 || ws.readyState === 3) {
        continue;
      }
      try {
        ws.send(content);
      } catch {
        // 忽略已断连的套接字
      }
    }
  }

  async sendRoomState(roomId: number, paged: boolean, sockets: WebSocket[]): Promise<void> {
    if (!sockets.length) return;
    const state = await fetchRoomState(this.db, roomId, paged);
    if (!state) return;
    const message = JSON.stringify({ type: 'update', ...state, onlineUserIds: this.getOnlineUserIds() });
    for (const ws of sockets) {
      try {
        ws.send(message);
      } catch {
        // 套接字可能已在读库期间断开。
      }
    }
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === '/online-users') {
      return new Response(JSON.stringify(this.getOnlineUserIds()), {
        headers: { 'Content-Type': 'application/json' }
      });
    }

    if (url.pathname === '/broadcast') {
      // 旧 Worker 在请求正文里发送快照，滚动发布时同样按连接版本分发。
      const roomId = Number(url.searchParams.get('room_id') ||
        (await request.json<{ room?: { id?: number } }>()).room?.id);
      if (!Number.isSafeInteger(roomId) || roomId <= 0) return new Response('Invalid room ID', { status: 400 });
      const paged: WebSocket[] = [];
      const legacy: WebSocket[] = [];
      for (const ws of this.state.getWebSockets()) {
        if (ws.readyState === 2 || ws.readyState === 3) continue;
        if (this.state.getTags(ws).includes('bill_paged')) paged.push(ws);
        else legacy.push(ws);
      }
      await Promise.all([this.sendRoomState(roomId, true, paged), this.sendRoomState(roomId, false, legacy)]);
      return new Response('OK');
    }

    if (request.headers.get('Upgrade') !== 'websocket') {
      return new Response('Expected Upgrade: websocket', { status: 426 });
    }

    const userId = url.searchParams.get('user_id') || '0';
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);

    const tags = url.searchParams.get('bill_paged') === '1' ? [userId, 'bill_paged'] : [userId];
    this.state.acceptWebSocket(server, tags);
    this.broadcastOnlineStatus();

    return new Response(null, {
      status: 101,
      webSocket: client
    });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (typeof message === 'string') {
      if (message === 'ping' || message === '{"type":"ping"}') {
        try {
          ws.send(JSON.stringify({ type: 'pong', ts: Date.now() }));
        } catch {
          // 忽略发送异常
        }
      }
    }
  }

  async webSocketClose(ws: WebSocket): Promise<void> {
    try {
      ws.close();
    } catch {
      // 忽略重复关闭
    }
    this.broadcastOnlineStatus(ws);
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    try {
      ws.close();
    } catch {
      // 忽略重复关闭
    }
    this.broadcastOnlineStatus(ws);
  }
}
