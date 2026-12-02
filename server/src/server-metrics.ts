import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { db, now } from './db.js';
import { env } from './env.js';

export type ServerMetricsRange = '1d' | '1w' | '1m';

export interface ServerMetricPoint {
  ts: number;
  ramUsedBytes: number;
  ramTotalBytes: number;
  ramFreeBytes: number;
  ramPercent: number;
  ssdUsedBytes: number;
  ssdTotalBytes: number;
  ssdFreeBytes: number;
  ssdPercent: number;
}

export interface ServerMetricsPayload {
  host: {
    hostname: string;
    platform: string;
    arch: string;
    uptimeSeconds: number;
    cpuCount: number;
  };
  live: ServerMetricPoint;
  range: ServerMetricsRange;
  windowMs: number;
  retentionDays: number;
  points: ServerMetricPoint[];
  stats: {
    sampleCount: number;
    oldestSampleTs: number;
    ramPeakPercent: number;
    ramAvgPercent: number;
    ramMinPercent: number;
    ssdPeakPercent: number;
    ssdAvgPercent: number;
    ssdMinPercent: number;
  };
}

export const RANGE_WINDOW_MS: Record<ServerMetricsRange, number> = {
  '1d': 24 * 60 * 60 * 1000,
  '1w': 7 * 24 * 60 * 60 * 1000,
  '1m': 30 * 24 * 60 * 60 * 1000,
};

export const RETENTION_DAYS = 31;
export const RETENTION_MS = RETENTION_DAYS * 24 * 60 * 60 * 1000;
const MAX_GRAPH_POINTS = 180;

db.exec(`
CREATE TABLE IF NOT EXISTS server_metrics_samples (
  ts INTEGER PRIMARY KEY,
  ram_used_bytes INTEGER NOT NULL,
  ram_total_bytes INTEGER NOT NULL,
  ram_percent REAL NOT NULL,
  ssd_used_bytes INTEGER NOT NULL,
  ssd_total_bytes INTEGER NOT NULL,
  ssd_percent REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_server_metrics_ts ON server_metrics_samples(ts);
`);

export function normalizeMetricsRange(raw: unknown): ServerMetricsRange {
  if (raw === '1w' || raw === '1m' || raw === '1d') return raw;
  return '1d';
}

const clampPercent = (n: number): number => {
  if (!Number.isFinite(n)) return 0;
  return Number(Math.min(100, Math.max(0, n)).toFixed(2));
};

/**
 * Parse Linux /proc/meminfo content into bytes and usage percentage.
 * Inside Docker on the Oracle Ubuntu ARM64 VM, /proc/meminfo reports the host's physical RAM.
 */
export function parseProcMeminfo(content: string): { usedBytes: number; totalBytes: number; freeBytes: number; percent: number } | null {
  const values = new Map<string, number>();
  for (const line of content.split('\n')) {
    const match = line.match(/^([A-Za-z_()]+):\s+(\d+)/);
    if (match) values.set(match[1], Number(match[2]));
  }
  const totalKb = values.get('MemTotal') ?? 0;
  if (totalKb <= 0) return null;
  const availableKb =
    values.get('MemAvailable') ??
    ((values.get('MemFree') ?? 0) +
      (values.get('Buffers') ?? 0) +
      (values.get('Cached') ?? 0) +
      (values.get('SReclaimable') ?? 0));
  const totalBytes = totalKb * 1024;
  const freeBytes = Math.min(totalBytes, Math.max(0, availableKb * 1024));
  const usedBytes = Math.max(0, totalBytes - freeBytes);
  const percent = clampPercent((usedBytes / totalBytes) * 100);
  return { usedBytes, totalBytes, freeBytes, percent };
}

export function readRamMetrics(): { usedBytes: number; totalBytes: number; freeBytes: number; percent: number } {
  try {
    if (fs.existsSync('/proc/meminfo')) {
      const parsed = parseProcMeminfo(fs.readFileSync('/proc/meminfo', 'utf8'));
      if (parsed) return parsed;
    }
  } catch {
    // Fall back to Node os module below.
  }
  const totalBytes = Math.max(1, os.totalmem());
  const freeBytes = Math.min(totalBytes, Math.max(0, os.freemem()));
  const usedBytes = Math.max(0, totalBytes - freeBytes);
  const percent = clampPercent((usedBytes / totalBytes) * 100);
  return { usedBytes, totalBytes, freeBytes, percent };
}

export function readSsdMetrics(targetPath?: string): { usedBytes: number; totalBytes: number; freeBytes: number; percent: number } {
  const candidates = [
    targetPath,
    path.dirname(env.dbPath),
    process.cwd(),
    '/',
  ].filter((p): p is string => Boolean(p));

  for (const candidate of candidates) {
    try {
      if (!fs.existsSync(candidate)) continue;
      const stat = fs.statfsSync(candidate);
      const blockSize = Number(stat.bsize) || 4096;
      const totalBlocks = Number(stat.blocks) || 0;
      if (totalBlocks <= 0) continue;
      const freeBlocks = Number(stat.bfree) || 0;
      const availBlocks = Number(stat.bavail ?? stat.bfree) || 0;
      const totalBytes = Math.max(0, totalBlocks * blockSize);
      const freeBytes = Math.min(totalBytes, Math.max(0, availBlocks * blockSize));
      const usedBytes = Math.min(totalBytes, Math.max(0, (totalBlocks - freeBlocks) * blockSize));
      const percent = totalBytes > 0 ? clampPercent((usedBytes / totalBytes) * 100) : 0;
      return { usedBytes, totalBytes, freeBytes, percent };
    } catch {
      // Try next candidate path.
    }
  }
  return { usedBytes: 0, totalBytes: 0, freeBytes: 0, percent: 0 };
}

export function collectLiveServerMetric(at = now()): ServerMetricPoint {
  const ram = readRamMetrics();
  const ssd = readSsdMetrics();
  return {
    ts: at,
    ramUsedBytes: ram.usedBytes,
    ramTotalBytes: ram.totalBytes,
    ramFreeBytes: ram.freeBytes,
    ramPercent: ram.percent,
    ssdUsedBytes: ssd.usedBytes,
    ssdTotalBytes: ssd.totalBytes,
    ssdFreeBytes: ssd.freeBytes,
    ssdPercent: ssd.percent,
  };
}

const insertStmt = db.prepare(`
  INSERT OR REPLACE INTO server_metrics_samples (
    ts, ram_used_bytes, ram_total_bytes, ram_percent, ssd_used_bytes, ssd_total_bytes, ssd_percent
  ) VALUES (?, ?, ?, ?, ?, ?, ?)
`);

const pruneStmt = db.prepare('DELETE FROM server_metrics_samples WHERE ts < ?');
const latestTsStmt = db.prepare('SELECT MAX(ts) AS max_ts FROM server_metrics_samples');
const rangeStmt = db.prepare(`
  SELECT ts, ram_used_bytes, ram_total_bytes, ram_percent, ssd_used_bytes, ssd_total_bytes, ssd_percent
  FROM server_metrics_samples
  WHERE ts >= ? AND ts <= ?
  ORDER BY ts ASC
`);

export function pruneServerMetrics(referenceTs = now()): number {
  const cutoff = referenceTs - RETENTION_MS;
  return pruneStmt.run(cutoff).changes;
}

export function recordServerMetricSample(at = now(), override?: Partial<ServerMetricPoint>): ServerMetricPoint {
  const base = collectLiveServerMetric(at);
  const sample: ServerMetricPoint = {
    ...base,
    ...override,
    ts: override?.ts ?? at,
  };
  sample.ramFreeBytes = Math.max(0, sample.ramTotalBytes - sample.ramUsedBytes);
  sample.ssdFreeBytes = Math.max(0, sample.ssdTotalBytes - sample.ssdUsedBytes);
  insertStmt.run(
    sample.ts,
    Math.round(sample.ramUsedBytes),
    Math.round(sample.ramTotalBytes),
    clampPercent(sample.ramPercent),
    Math.round(sample.ssdUsedBytes),
    Math.round(sample.ssdTotalBytes),
    clampPercent(sample.ssdPercent),
  );
  pruneServerMetrics(sample.ts);
  return sample;
}

function rowToPoint(row: any): ServerMetricPoint {
  const ramUsedBytes = Number(row.ram_used_bytes) || 0;
  const ramTotalBytes = Number(row.ram_total_bytes) || 0;
  const ssdUsedBytes = Number(row.ssd_used_bytes) || 0;
  const ssdTotalBytes = Number(row.ssd_total_bytes) || 0;
  return {
    ts: Number(row.ts),
    ramUsedBytes,
    ramTotalBytes,
    ramFreeBytes: Math.max(0, ramTotalBytes - ramUsedBytes),
    ramPercent: clampPercent(Number(row.ram_percent)),
    ssdUsedBytes,
    ssdTotalBytes,
    ssdFreeBytes: Math.max(0, ssdTotalBytes - ssdUsedBytes),
    ssdPercent: clampPercent(Number(row.ssd_percent)),
  };
}

export function downsampleMetricPoints(points: ServerMetricPoint[], maxPoints = MAX_GRAPH_POINTS): ServerMetricPoint[] {
  if (points.length <= maxPoints || maxPoints < 2) return points;
  const first = points[0];
  const last = points[points.length - 1];
  const span = Math.max(1, last.ts - first.ts);
  const bucketCount = maxPoints - 1;
  const bucketWidth = span / bucketCount;
  const buckets: ServerMetricPoint[][] = Array.from({ length: bucketCount }, () => []);

  for (let i = 0; i < points.length - 1; i++) {
    const pt = points[i];
    const idx = Math.min(bucketCount - 1, Math.max(0, Math.floor((pt.ts - first.ts) / bucketWidth)));
    buckets[idx].push(pt);
  }

  const out: ServerMetricPoint[] = [];
  for (const bucket of buckets) {
    if (bucket.length === 0) continue;
    const n = bucket.length;
    const avg = (fn: (p: ServerMetricPoint) => number) => bucket.reduce((sum, p) => sum + fn(p), 0) / n;
    const ramUsedBytes = Math.round(avg((p) => p.ramUsedBytes));
    const ramTotalBytes = Math.round(avg((p) => p.ramTotalBytes));
    const ssdUsedBytes = Math.round(avg((p) => p.ssdUsedBytes));
    const ssdTotalBytes = Math.round(avg((p) => p.ssdTotalBytes));
    out.push({
      ts: Math.round(avg((p) => p.ts)),
      ramUsedBytes,
      ramTotalBytes,
      ramFreeBytes: Math.max(0, ramTotalBytes - ramUsedBytes),
      ramPercent: clampPercent(avg((p) => p.ramPercent)),
      ssdUsedBytes,
      ssdTotalBytes,
      ssdFreeBytes: Math.max(0, ssdTotalBytes - ssdUsedBytes),
      ssdPercent: clampPercent(avg((p) => p.ssdPercent)),
    });
  }
  out.push(last);
  return out;
}

export function getServerMetrics(
  rawRange: unknown = '1d',
  opts?: { currentTs?: number; recordIfStaleMs?: number },
): ServerMetricsPayload {
  const range = normalizeMetricsRange(rawRange);
  const currentTs = opts?.currentTs ?? now();
  const recordIfStaleMs = opts?.recordIfStaleMs ?? 30_000;
  const windowMs = RANGE_WINDOW_MS[range];

  const latestRow = latestTsStmt.get() as { max_ts: number | null } | undefined;
  const latestTs = latestRow?.max_ts ?? null;
  const live =
    latestTs === null || currentTs - latestTs >= recordIfStaleMs
      ? recordServerMetricSample(currentTs)
      : collectLiveServerMetric(currentTs);

  const rawRows = rangeStmt.all(currentTs - windowMs, currentTs) as any[];
  const rawPoints = rawRows.map(rowToPoint);
  if (rawPoints.length === 0 || rawPoints[rawPoints.length - 1].ts < live.ts) {
    rawPoints.push(live);
  }

  const sampleCount = rawPoints.length;
  let ramPeak = 0;
  let ramMin = 100;
  let ramSum = 0;
  let ssdPeak = 0;
  let ssdMin = 100;
  let ssdSum = 0;
  for (const p of rawPoints) {
    if (p.ramPercent > ramPeak) ramPeak = p.ramPercent;
    if (p.ramPercent < ramMin) ramMin = p.ramPercent;
    ramSum += p.ramPercent;
    if (p.ssdPercent > ssdPeak) ssdPeak = p.ssdPercent;
    if (p.ssdPercent < ssdMin) ssdMin = p.ssdPercent;
    ssdSum += p.ssdPercent;
  }

  const points = downsampleMetricPoints(rawPoints, MAX_GRAPH_POINTS);

  return {
    host: {
      hostname: os.hostname(),
      platform: os.platform(),
      arch: os.arch(),
      uptimeSeconds: Math.floor(os.uptime()),
      cpuCount: os.cpus()?.length || 1,
    },
    live,
    range,
    windowMs,
    retentionDays: RETENTION_DAYS,
    points,
    stats: {
      sampleCount,
      oldestSampleTs: rawPoints[0]?.ts ?? live.ts,
      ramPeakPercent: clampPercent(ramPeak),
      ramAvgPercent: clampPercent(sampleCount > 0 ? ramSum / sampleCount : live.ramPercent),
      ramMinPercent: clampPercent(sampleCount > 0 ? ramMin : live.ramPercent),
      ssdPeakPercent: clampPercent(ssdPeak),
      ssdAvgPercent: clampPercent(sampleCount > 0 ? ssdSum / sampleCount : live.ssdPercent),
      ssdMinPercent: clampPercent(sampleCount > 0 ? ssdMin : live.ssdPercent),
    },
  };
}

let samplerTimer: ReturnType<typeof setInterval> | null = null;

export function startServerMetricsSampler(intervalMs = 60_000): void {
  if (samplerTimer) return;
  try {
    recordServerMetricSample();
  } catch (err) {
    console.warn('[server-metrics] initial sample failed:', (err as Error)?.message);
  }
  samplerTimer = setInterval(() => {
    try {
      recordServerMetricSample();
    } catch (err) {
      console.warn('[server-metrics] sample failed:', (err as Error)?.message);
    }
  }, intervalMs);
  samplerTimer.unref?.();
}

export function stopServerMetricsSampler(): void {
  if (samplerTimer) {
    clearInterval(samplerTimer);
    samplerTimer = null;
  }
}
