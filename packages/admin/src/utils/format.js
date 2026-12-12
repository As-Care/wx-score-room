export function formatTime(timeStr) {
  if (!timeStr) return '—';
  try {
    const iso = String(timeStr).includes('T')
      ? String(timeStr)
      : String(timeStr).replace(' ', 'T') + 'Z';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return timeStr;
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  } catch {
    return timeStr;
  }
}

export { roundScore as formatScore } from '../../../miniprogram/shared/score.js';
