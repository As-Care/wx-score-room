import type { Bindings } from '../types';

/**
 * Durable Object 房间实时网关类（基于 WebSocket Hibernation API 节省计算时长）
 */
export class RoomDO implements DurableObject {
  state: DurableObjectState;

  constructor(state: DurableObjectState, _env: Bindings) {
    this.state = state;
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
        const id = parseInt(tags[0], 10);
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

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === '/online-users') {
      return new Response(JSON.stringify(this.getOnlineUserIds()), {
        headers: { 'Content-Type': 'application/json' }
      });
    }

    if (url.pathname === '/broadcast') {
      const body = await request.text();
      let sendContent = body;
      try {
        const payload = JSON.parse(body) as Record<string, unknown>;
        payload.onlineUserIds = this.getOnlineUserIds();
        sendContent = JSON.stringify(payload);
      } catch {
        // 原样透传非 JSON 内容
      }

      for (const ws of this.state.getWebSockets()) {
        if (ws.readyState === 2 || ws.readyState === 3) continue;
        try {
          ws.send(sendContent);
        } catch {
          // 忽略已断连套接字
        }
      }
      return new Response('OK');
    }

    if (request.headers.get('Upgrade') !== 'websocket') {
      return new Response('Expected Upgrade: websocket', { status: 426 });
    }

    const userId = url.searchParams.get('user_id') || '0';
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);

    this.state.acceptWebSocket(server, [userId]);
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
