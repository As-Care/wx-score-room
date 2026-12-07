import { Message } from '@arco-design/web-vue';
import { API_BASE } from '../config';
import router from '../router';

let isHandlingUnauthorized = false;

function handleUnauthorized(msg) {
  localStorage.removeItem('admin_token');
  if (isHandlingUnauthorized) return;
  isHandlingUnauthorized = true;
  Message.error(msg || '登录状态已失效，请重新登录');
  router.replace('/login').finally(() => {
    setTimeout(() => {
      isHandlingUnauthorized = false;
    }, 500);
  });
}

/**
 * 管理端统一请求封装：自动拼接 query、附加 Bearer Token、统一处理 401 失效跳转
 */
export async function apiRequest(path, options = {}) {
  const { method = 'GET', params = null, body = null, auth = true } = options;

  let url = `${API_BASE}${path}`;
  if (params && typeof params === 'object') {
    const search = new URLSearchParams();
    Object.entries(params).forEach(([key, val]) => {
      if (val !== undefined && val !== null && val !== '') {
        search.set(key, String(val));
      }
    });
    const qs = search.toString();
    if (qs) {
      url += (url.includes('?') ? '&' : '?') + qs;
    }
  }

  const headers = {};
  if (auth) {
    const token = localStorage.getItem('admin_token');
    if (token) {
      headers['Authorization'] = `Bearer ${token}`;
    }
  }
  if (body !== null && body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }

  const response = await fetch(url, {
    method,
    headers,
    body: body !== null && body !== undefined ? JSON.stringify(body) : undefined
  });

  let result = null;
  try {
    result = await response.json();
  } catch {
    throw new Error(`服务响应异常 (${response.status})`);
  }

  if (response.status === 401 || result?.code === 401) {
    if (auth) {
      handleUnauthorized(result?.message);
    }
    throw new Error(result?.message || '未授权访问');
  }

  if (!response.ok || result?.code !== 0) {
    throw new Error(result?.message || `请求失败 (${response.status})`);
  }

  return result.data;
}
