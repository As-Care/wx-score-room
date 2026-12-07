/**
 * 将数值安全四舍五入到最多 2 位小数，避免 IEEE 754 浮点误差积累
 */
export function roundScore(value: unknown): number {
  const num = typeof value === 'number' ? value : parseFloat(String(value ?? 0));
  if (!Number.isFinite(num)) return 0;
  return Math.round((num + Number.EPSILON) * 100) / 100;
}

/**
 * 校验正数分值是否在合理范围内 (0, max]
 */
export function parsePositiveScore(value: unknown, max = 1_000_000): number | null {
  const num = typeof value === 'number' ? value : parseFloat(String(value ?? ''));
  if (!Number.isFinite(num) || num <= 0 || num > max) {
    return null;
  }
  const rounded = roundScore(num);
  return rounded > 0 ? rounded : null;
}

/**
 * 校验非负数分值 [0, max]
 */
export function parseNonNegativeScore(value: unknown, max = 1_000_000): number | null {
  if (value === '' || value === null || value === undefined) return 0;
  const num = typeof value === 'number' ? value : parseFloat(String(value));
  if (!Number.isFinite(num) || num < 0 || num > max) {
    return null;
  }
  return roundScore(num);
}

/**
 * 解析正整数 ID
 */
export function parsePositiveInt(value: unknown): number | null {
  const num = typeof value === 'number' ? value : parseInt(String(value ?? ''), 10);
  if (!Number.isInteger(num) || num <= 0) {
    return null;
  }
  return num;
}
