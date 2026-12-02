import type { ServerMetricPoint, ServerMetricsRange } from './configApi';

export const SERVER_METRICS_RANGES: readonly { value: ServerMetricsRange; label: string }[] = [
  { value: '1d', label: '1 day' },
  { value: '1w', label: '1 week' },
  { value: '1m', label: '1 month' },
];

export function formatStorageBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let val = bytes;
  let idx = 0;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx++;
  }
  const decimals = idx >= 3 ? 2 : idx === 2 ? 1 : 0;
  return `${val.toFixed(decimals)} ${units[idx]}`;
}

export function formatUptime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return '0m';
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const mins = Math.floor((seconds % 3600) / 60);
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${mins}m`;
  return `${Math.max(1, mins)}m`;
}

export function usageTone(percent: number): 'ok' | 'warn' | 'danger' {
  if (percent >= 90) return 'danger';
  if (percent >= 75) return 'warn';
  return 'ok';
}

export function formatAxisTime(ts: number, range: ServerMetricsRange): string {
  const date = new Date(ts);
  if (range === '1d') {
    return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }
  if (range === '1w') {
    return date.toLocaleDateString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' });
  }
  return date.toLocaleDateString([], { month: 'short', day: 'numeric' });
}

export interface ChartCoord {
  x: number;
  ramY: number;
  ssdY: number;
  point: ServerMetricPoint;
}

export function computeChartCoords(
  points: ServerMetricPoint[],
  box: { left: number; top: number; width: number; height: number },
): {
  coords: ChartCoord[];
  ramLinePath: string;
  ramAreaPath: string;
  ssdLinePath: string;
  ssdAreaPath: string;
} {
  const { left, top, width, height } = box;
  const bottom = top + height;
  const clampY = (pct: number) => {
    const clamped = Math.min(100, Math.max(0, Number.isFinite(pct) ? pct : 0));
    return Number((bottom - (clamped / 100) * height).toFixed(2));
  };

  if (points.length === 0) {
    return { coords: [], ramLinePath: '', ramAreaPath: '', ssdLinePath: '', ssdAreaPath: '' };
  }

  if (points.length === 1) {
    const p = points[0];
    const ramY = clampY(p.ramPercent);
    const ssdY = clampY(p.ssdPercent);
    const xStart = left;
    const xEnd = left + width;
    return {
      coords: [{ x: xEnd, ramY, ssdY, point: p }],
      ramLinePath: `M ${xStart} ${ramY} L ${xEnd} ${ramY}`,
      ramAreaPath: `M ${xStart} ${bottom} L ${xStart} ${ramY} L ${xEnd} ${ramY} L ${xEnd} ${bottom} Z`,
      ssdLinePath: `M ${xStart} ${ssdY} L ${xEnd} ${ssdY}`,
      ssdAreaPath: `M ${xStart} ${bottom} L ${xStart} ${ssdY} L ${xEnd} ${ssdY} L ${xEnd} ${bottom} Z`,
    };
  }

  const minTs = points[0].ts;
  const maxTs = points[points.length - 1].ts;
  const span = maxTs - minTs;

  const coords: ChartCoord[] = points.map((p, idx) => {
    const ratio = span > 0 ? (p.ts - minTs) / span : idx / (points.length - 1);
    const x = Number((left + ratio * width).toFixed(2));
    return {
      x,
      ramY: clampY(p.ramPercent),
      ssdY: clampY(p.ssdPercent),
      point: p,
    };
  });

  const buildLine = (getY: (c: ChartCoord) => number) =>
    coords.map((c, i) => `${i === 0 ? 'M' : 'L'} ${c.x} ${getY(c)}`).join(' ');

  const buildArea = (getY: (c: ChartCoord) => number) => {
    const first = coords[0];
    const last = coords[coords.length - 1];
    return `M ${first.x} ${bottom} ${coords.map((c) => `L ${c.x} ${getY(c)}`).join(' ')} L ${last.x} ${bottom} Z`;
  };

  return {
    coords,
    ramLinePath: buildLine((c) => c.ramY),
    ramAreaPath: buildArea((c) => c.ramY),
    ssdLinePath: buildLine((c) => c.ssdY),
    ssdAreaPath: buildArea((c) => c.ssdY),
  };
}
