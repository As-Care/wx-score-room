/**
 * 格式化 UTC 时间字符串为本地时区时间 (YYYY-MM-DD HH:mm)
 */
function formatZeroPadding(d) {
  const pad = (n) => (n < 10 ? '0' + n : String(n));
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function parseUtcTimestamp(utcString) {
  if (!utcString) return null;
  const raw = String(utcString).trim();
  if (!raw) return null;
  const isoStr = raw.includes('T') ? raw : raw.replace(' ', 'T') + 'Z';
  const d = new Date(isoStr);
  if (!isNaN(d.getTime())) return d.getTime();
  const fallback = new Date(raw.replace(/-/g, '/'));
  return isNaN(fallback.getTime()) ? null : fallback.getTime();
}

function formatDurationText(startMs, endMs) {
  if (!startMs || !endMs) return '';
  const diffMin = Math.max(0, Math.floor((endMs - startMs) / 60000));
  if (diffMin < 1) return '不到1分钟';
  if (diffMin < 60) return `${diffMin}分钟`;
  const hours = Math.floor(diffMin / 60);
  const mins = diffMin % 60;
  return mins > 0 ? `${hours}小时${mins}分` : `${hours}小时`;
}

function formatLocalTime(utcString) {
  if (!utcString) return '';
  const ts = parseUtcTimestamp(utcString);
  if (!ts) return utcString;
  return formatZeroPadding(new Date(ts));
}

/**
 * 规范分值，避免 JS 浮点精度尾巴（如 -55.599999999999994 -> -55.6）
 */
function sanitizeScore(num) {
  if (num === null || num === undefined || num === '') return 0;
  const parsed = parseFloat(num);
  if (isNaN(parsed)) return 0;
  return Math.round((parsed + Number.EPSILON) * 100) / 100;
}

/**
 * 格式化交易流水列表，并按时间正序计算有效局数序号 (R1, R2...)
 */
function formatTransactionsList(transactions) {
  const formatted = (transactions || []).map((t) => ({
    ...t,
    amount: sanitizeScore(t.amount),
    tea_deducted: sanitizeScore(t.tea_deducted),
    raw_created_at: t.raw_created_at || t.created_at,
    created_at: formatLocalTime(t.created_at)
  }));

  let roundCounter = 0;
  for (let i = formatted.length - 1; i >= 0; i--) {
    if (formatted[i].is_undone !== 1) {
      roundCounter++;
      formatted[i].round_name = `R${formatted[i].round_no ?? roundCounter}`;
    } else {
      formatted[i].round_name = '—';
    }
  }
  return formatted;
}

/**
 * 从扫码结果或分享参数中提取 6 位字母+数字房间号
 */
function parseRoomCodeFromScan(rawResult) {
  if (!rawResult) return '';
  let text = String(rawResult).trim();
  try {
    text = decodeURIComponent(text);
  } catch (e) {
    // 忽略非标准编码字符串
  }

  // 1. 纯 6 位字母/数字房间号
  if (/^[A-Za-z0-9]{6}$/.test(text)) {
    return text.toUpperCase();
  }

  // 2. URL 或 scene 参数携带 room_code=XXXXXX / code=XXXXXX
  const roomCodeMatch = text.match(/(?:room_code|code)=([A-Za-z0-9]{6})/i);
  if (roomCodeMatch && roomCodeMatch[1]) {
    return roomCodeMatch[1].toUpperCase();
  }

  return '';
}

module.exports = {
  parseUtcTimestamp,
  formatDurationText,
  formatLocalTime,
  sanitizeScore,
  formatTransactionsList,
  parseRoomCodeFromScan
};
