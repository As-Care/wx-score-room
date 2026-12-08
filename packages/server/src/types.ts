export type Bindings = {
  DB: D1Database;
  AVATARS: R2Bucket;
  ROOM_DO: DurableObjectNamespace;
  WX_APPID?: string;
  WX_SECRET?: string;
  ALLOW_LOCAL_MOCK_LOGIN?: string;
  ADMIN_USERNAME?: string;
  ADMIN_PASSWORD?: string;
  ADMIN_TOKEN_SECRET?: string;
  PUBLIC_ASSET_BASE?: string;
};

export type AppEnv = {
  Bindings: Bindings;
};

export interface UserRow {
  id: number;
  openid: string;
  nickname: string;
  avatar_url: string | null;
  status?: number;
  is_guest?: number;
  created_at: string;
}

export interface RoomRow {
  id: number;
  room_code: string;
  owner_id: number;
  total_tea_money: number;
  tea_money_per_tx: number;
  tea_mode: number;
  accumulated_tea_money: number;
  version: number;
  status: number;
  created_at: string;
}

export interface RoomPlayerRow {
  user_id: number;
  nickname: string;
  avatar_url: string | null;
  score: number;
  is_guest?: number;
  has_tx?: number;
}

export interface TransactionRow {
  id: number;
  room_id?: number;
  from_user_id: number;
  from_nickname?: string;
  to_user_id: number;
  to_nickname?: string;
  amount: number;
  tea_deducted: number;
  is_undone: number;
  created_at: string;
}
