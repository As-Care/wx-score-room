import type { Bindings, UserRow } from '../types';
import { AppError } from './response';

const DEFAULT_ADMIN_USERNAME = 'admin';
const DEFAULT_ADMIN_PASSWORD = 'admin123!';
const DEFAULT_ADMIN_SECRET = 'wx-score-room-dev-admin-secret-change-in-prod';
const ADMIN_TOKEN_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 天
const USER_SESSION_TTL_SECONDS = 30 * 24 * 60 * 60;

const encoder = new TextEncoder();

function base64UrlEncode(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function base64UrlDecode(str: string): string {
  const padded = str.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (str.length % 4)) % 4);
  return atob(padded);
}

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

async function signHmac(data: string, secret: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, encoder.encode(data));
  return base64UrlEncode(new Uint8Array(sig));
}

function getAdminCredentials(env: Bindings) {
  const username = env.ADMIN_USERNAME || DEFAULT_ADMIN_USERNAME;
  const password = env.ADMIN_PASSWORD || DEFAULT_ADMIN_PASSWORD;
  const secret = env.ADMIN_TOKEN_SECRET || env.WX_SECRET || DEFAULT_ADMIN_SECRET;

  if (!env.ADMIN_PASSWORD || !env.ADMIN_TOKEN_SECRET) {
    console.warn('[Security] ADMIN_PASSWORD 或 ADMIN_TOKEN_SECRET 未通过 Wrangler Secret 配置，当前正在使用默认回退值');
  }
  return { username, password, secret };
}

export function verifyAdminLogin(username: string, password: string, env: Bindings): boolean {
  const creds = getAdminCredentials(env);
  return timingSafeEqual(username, creds.username) && timingSafeEqual(password, creds.password);
}

export async function issueAdminToken(username: string, env: Bindings): Promise<string> {
  const { secret } = getAdminCredentials(env);
  const payload = {
    sub: username,
    role: 'admin',
    exp: Date.now() + ADMIN_TOKEN_TTL_MS
  };
  const payloadB64 = base64UrlEncode(encoder.encode(JSON.stringify(payload)));
  const signature = await signHmac(payloadB64, secret);
  return `${payloadB64}.${signature}`;
}

export async function authenticateAdmin(request: Request, env: Bindings): Promise<void> {
  const authHeader = request.headers.get('Authorization');
  if (!authHeader) {
    throw new AppError(401, '未携带管理员登录凭证', 401);
  }

  const token = authHeader.replace(/^Bearer\s+/i, '').trim();
  if (!token) {
    throw new AppError(401, '管理员登录凭证为空', 401);
  }

  const parts = token.split('.');
  if (parts.length !== 2) {
    throw new AppError(401, '无效的管理员登录凭证，请重新登录', 401);
  }

  const [payloadB64, providedSig] = parts;
  const { secret } = getAdminCredentials(env);
  const expectedSig = await signHmac(payloadB64, secret);

  if (!timingSafeEqual(providedSig, expectedSig)) {
    throw new AppError(401, '管理员登录凭证校验失败，请重新登录', 401);
  }

  try {
    const payload = JSON.parse(base64UrlDecode(payloadB64)) as { role?: string; exp?: number };
    if (payload.role !== 'admin' || !payload.exp || Date.now() > payload.exp) {
      throw new AppError(401, '管理员登录已过期，请重新登录', 401);
    }
  } catch (err) {
    if (err instanceof AppError) throw err;
    throw new AppError(401, '无效的管理员登录凭证', 401);
  }
}

async function hashSessionToken(token: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(token));
  return base64UrlEncode(new Uint8Array(digest));
}

export async function issueUserSession(db: D1Database, userId: number): Promise<string> {
  const token = base64UrlEncode(crypto.getRandomValues(new Uint8Array(32)));
  const hash = await hashSessionToken(token);
  await db.batch([
    db.prepare('DELETE FROM user_sessions WHERE expires_at <= unixepoch()'),
    db.prepare('INSERT INTO user_sessions (token_hash, user_id, expires_at) VALUES (?, ?, unixepoch() + ?)')
      .bind(hash, userId, USER_SESSION_TTL_SECONDS)
  ]);
  return token;
}

function allowsLocalMockLogin(request: Request, env: Bindings): boolean {
  if (env.ALLOW_LOCAL_MOCK_LOGIN !== 'true') return false;
  const { hostname } = new URL(request.url);
  return ['localhost', '127.0.0.1', '[::1]'].includes(hostname);
}

export async function findSessionUser(request: Request, env: Bindings, token: string): Promise<UserRow | null> {
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
  const user = await env.DB.prepare(
    `SELECT u.id, u.openid, u.nickname, u.avatar_url, u.created_at, u.status, COALESCE(u.is_guest, 0) AS is_guest
     FROM user_sessions s JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = ? AND s.expires_at > unixepoch() AND u.id > 0 AND COALESCE(u.is_guest, 0) = 0`
  ).bind(await hashSessionToken(token)).first<UserRow>();
  if (user?.openid.startsWith('mock_openid_') && !allowsLocalMockLogin(request, env)) return null;
  return user;
}

export async function authenticateUser(request: Request, env: Bindings): Promise<UserRow> {
  const authHeader = request.headers.get('Authorization');
  if (!authHeader) {
    throw new AppError(401, '未携带登录授权凭证', 200);
  }

  const token = authHeader.replace(/^Bearer\s+/i, '').trim();
  if (!token) {
    throw new AppError(401, '授权凭证无效', 200);
  }

  const user = await findSessionUser(request, env, token);

  if (!user) {
    throw new AppError(401, '登录状态已失效，请重新登录', 200);
  }

  if (user.status === 0) {
    throw new AppError(403, '您的账号已被管理员封禁，无法使用系统服务', 403);
  }

  return user;
}

/**
 * 登录时获取或自动注册用户（含封禁拦截）
 */
export async function dbGetOrCreateUser(db: D1Database, openid: string): Promise<UserRow> {
  if (!openid || openid === 'system_tea_vault') {
    throw new AppError(400, '无效的用户标识');
  }

  let user = await db
    .prepare('SELECT id, openid, nickname, avatar_url, created_at, status FROM users WHERE openid = ? AND id > 0')
    .bind(openid)
    .first<UserRow>();

  if (user && user.status === 0) {
    throw new AppError(403, '您的账号已被管理员封禁，无法使用系统服务', 403);
  }

  if (!user) {
    const randomNum = Math.floor(1000 + Math.random() * 9000).toString();
    const defaultName = `玩家_${randomNum}`;
    await db
      .prepare('INSERT OR IGNORE INTO users (openid, nickname, status) VALUES (?, ?, 1)')
      .bind(openid, defaultName)
      .run();

    user = await db
      .prepare('SELECT id, openid, nickname, avatar_url, created_at, status FROM users WHERE openid = ? AND id > 0')
      .bind(openid)
      .first<UserRow>();

    if (!user) {
      throw new AppError(500, '用户初始化失败，请重试');
    }
    if (user.status === 0) {
      throw new AppError(403, '您的账号已被管理员封禁，无法使用系统服务', 403);
    }
  }

  return user;
}

/**
 * 正式登录通过微信换取 openid。本地联调须显式开启并使用测试凭证。
 */
export async function fetchOpenId(code: string, bindings: Bindings, request: Request): Promise<string> {
  const appid = (bindings.WX_APPID || '').trim();
  const secret = (bindings.WX_SECRET || '').trim();

  if (code.startsWith('test_') || code === 'the code is a mock one') {
    if (allowsLocalMockLogin(request, bindings)) return `mock_openid_${code}`;
    throw new AppError(400, '微信登录凭证无效，请重新登录');
  }
  if (!appid || !secret) {
    throw new AppError(503, '微信登录服务未配置，请联系管理员', 503);
  }

  const url = `https://api.weixin.qq.com/sns/jscode2session?appid=${encodeURIComponent(appid)}&secret=${encodeURIComponent(secret)}&js_code=${encodeURIComponent(code)}&grant_type=authorization_code`;
  try {
    const response = await fetch(url);
    const body = (await response.json()) as { openid?: string; errcode?: number; errmsg?: string };
    if (response.ok && !body.errcode && typeof body.openid === 'string' && body.openid) {
      return body.openid;
    }
    console.error('[fetchOpenId] 微信验证接口返回错误:', body);
    const errCodeTag = body.errcode ? `(${body.errcode})` : '';
    throw new AppError(400, `微信登录校验失败${errCodeTag}，请重试`);
  } catch (err) {
    if (err instanceof AppError) throw err;
    console.error('[fetchOpenId] 微信 Code 校验请求失败:', err);
    throw new AppError(502, '微信登录服务暂时不可用，请稍后重试');
  }
}
