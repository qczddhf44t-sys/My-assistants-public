import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'assistant-metrics-'));
Object.assign(process.env, {
  SESSION_SECRET: 'test-session-secret-metrics',
  DB_PATH: path.join(temp, 'test.db'),
  FILES_PATH: path.join(temp, 'files'),
  ASSISTANT_CODEX_HOME: path.join(temp, 'codex'),
  DEV_LOGIN: '1',
  HOST: '127.0.0.1',
  COMPUTER_PROVIDER: 'disabled',
  MODEL_PROVIDER: 'codex',
  NODE_ENV: 'test',
});

const { db } = await import('../../server/src/db.js');
const {
  parseProcMeminfo,
  readRamMetrics,
  readSsdMetrics,
  recordServerMetricSample,
  getServerMetrics,
  downsampleMetricPoints,
  RANGE_WINDOW_MS,
  RETENTION_DAYS,
} = await import('../../server/src/server-metrics.js');
const { api } = await import('../../server/src/routes.js');
const { configApi } = await import('../../server/src/routes-config.js');
const { Hono } = await import('hono');
const {
  formatStorageBytes,
  formatUptime,
  usageTone,
  computeChartCoords,
  SERVER_METRICS_RANGES,
} = await import('../../web/src/lib/serverMetrics.js');

const app = new Hono().route('/api', api).route('/api', configApi);
const login = await app.request('/api/auth/dev', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ email: 'owner@assistant.local', name: 'Tester' }),
});
const cookie = login.headers.get('set-cookie')!.split(';')[0];

after(() => {
  db.close();
  fs.rmSync(temp, { recursive: true, force: true });
});

test('parseProcMeminfo parses Oracle Linux /proc/meminfo MemTotal and MemAvailable', () => {
  const sample = [
    'MemTotal:       12582912 kB',
    'MemFree:         2097152 kB',
    'MemAvailable:    7549747 kB',
    'Buffers:          262144 kB',
    'Cached:          4194304 kB',
  ].join('\n');
  const parsed = parseProcMeminfo(sample);
  assert.ok(parsed);
  assert.equal(parsed.totalBytes, 12582912 * 1024);
  assert.equal(parsed.freeBytes, 7549747 * 1024);
  assert.equal(parsed.usedBytes, (12582912 - 7549747) * 1024);
  assert.equal(parsed.percent, 40);
});

test('parseProcMeminfo falls back to MemFree + Buffers + Cached + SReclaimable when MemAvailable is absent', () => {
  const sample = [
    'MemTotal:       1000000 kB',
    'MemFree:         200000 kB',
    'Buffers:          50000 kB',
    'Cached:          200000 kB',
    'SReclaimable:     50000 kB',
  ].join('\n');
  const parsed = parseProcMeminfo(sample);
  assert.ok(parsed);
  assert.equal(parsed.percent, 50);
});

test('readRamMetrics and readSsdMetrics return valid positive host measurements', () => {
  const ram = readRamMetrics();
  assert.ok(ram.totalBytes > 0);
  assert.ok(ram.usedBytes >= 0 && ram.usedBytes <= ram.totalBytes);
  assert.ok(ram.percent >= 0 && ram.percent <= 100);

  const ssd = readSsdMetrics(temp);
  assert.ok(ssd.totalBytes > 0);
  assert.ok(ssd.usedBytes >= 0 && ssd.usedBytes <= ssd.totalBytes);
  assert.ok(ssd.percent >= 0 && ssd.percent <= 100);
});

test('history retention supports 1 day (1d), 1 week (1w), and 1 month (1m) and prunes older than 31 days', () => {
  db.prepare('DELETE FROM server_metrics_samples').run();
  const baseTs = 1_800_000_000_000;
  const DAY = 24 * 60 * 60 * 1000;

  // Insert sample older than 31 days (should be pruned)
  recordServerMetricSample(baseTs - 35 * DAY, { ramPercent: 99, ssdPercent: 99 });
  // Insert sample at 20 days ago (included in 1m, not 1w or 1d)
  recordServerMetricSample(baseTs - 20 * DAY, { ramPercent: 70, ssdPercent: 60 });
  // Insert sample at 4 days ago (included in 1m and 1w, not 1d)
  recordServerMetricSample(baseTs - 4 * DAY, { ramPercent: 50, ssdPercent: 45 });
  // Insert sample at 6 hours ago (included in 1d, 1w, and 1m)
  recordServerMetricSample(baseTs - 6 * 3600 * 1000, { ramPercent: 30, ssdPercent: 25 });
  // Insert sample at baseTs
  recordServerMetricSample(baseTs, { ramPercent: 40, ssdPercent: 35 });

  // Verify the 35-day-old sample was pruned automatically
  const totalInDb = (db.prepare('SELECT COUNT(*) AS n FROM server_metrics_samples').get() as { n: number }).n;
  assert.equal(totalInDb, 4);

  const dayMetrics = getServerMetrics('1d', { currentTs: baseTs, recordIfStaleMs: 60_000 });
  assert.equal(dayMetrics.range, '1d');
  assert.equal(dayMetrics.windowMs, RANGE_WINDOW_MS['1d']);
  assert.equal(dayMetrics.retentionDays, RETENTION_DAYS);
  assert.equal(dayMetrics.points.length, 2);
  assert.equal(dayMetrics.stats.ramPeakPercent, 40);
  assert.equal(dayMetrics.stats.ssdPeakPercent, 35);

  const weekMetrics = getServerMetrics('1w', { currentTs: baseTs, recordIfStaleMs: 60_000 });
  assert.equal(weekMetrics.range, '1w');
  assert.equal(weekMetrics.points.length, 3);
  assert.equal(weekMetrics.stats.ramPeakPercent, 50);
  assert.equal(weekMetrics.stats.ssdPeakPercent, 45);

  const monthMetrics = getServerMetrics('1m', { currentTs: baseTs, recordIfStaleMs: 60_000 });
  assert.equal(monthMetrics.range, '1m');
  assert.equal(monthMetrics.points.length, 4);
  assert.equal(monthMetrics.stats.ramPeakPercent, 70);
  assert.equal(monthMetrics.stats.ssdPeakPercent, 60);
});

test('GET /api/server-metrics returns live RAM & SSD usage and history for 1d, 1w, 1m', async () => {
  for (const r of ['1d', '1w', '1m'] as const) {
    const res = await app.request(`/api/server-metrics?range=${r}`, {
      headers: { cookie },
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as any;
    assert.equal(body.range, r);
    assert.ok(body.live.ramTotalBytes > 0);
    assert.ok(body.live.ssdTotalBytes > 0);
    assert.ok(Array.isArray(body.points) && body.points.length >= 1);
    assert.ok(body.host.cpuCount >= 1);
  }
});

test('downsampleMetricPoints caps dense time series while preserving latest point', () => {
  const pts = Array.from({ length: 400 }, (_, i) => ({
    ts: 1000 + i * 60_000,
    ramUsedBytes: 4e9,
    ramTotalBytes: 12e9,
    ramFreeBytes: 8e9,
    ramPercent: 33.3,
    ssdUsedBytes: 15e9,
    ssdTotalBytes: 50e9,
    ssdFreeBytes: 35e9,
    ssdPercent: 30,
  }));
  const down = downsampleMetricPoints(pts, 50);
  assert.ok(down.length <= 50);
  assert.equal(down[down.length - 1].ts, pts[pts.length - 1].ts);
});

test('web serverMetrics helpers format bytes, uptime, tone and SVG paths', () => {
  assert.equal(SERVER_METRICS_RANGES.map((r) => r.value).join(','), '1d,1w,1m');
  assert.equal(formatStorageBytes(12 * 1024 * 1024 * 1024), '12.00 GB');
  assert.equal(formatUptime(90061), '1d 1h');
  assert.equal(usageTone(45), 'ok');
  assert.equal(usageTone(80), 'warn');
  assert.equal(usageTone(95), 'danger');

  const chart = computeChartCoords(
    [
      {
        ts: 1000,
        ramUsedBytes: 6e9,
        ramTotalBytes: 12e9,
        ramFreeBytes: 6e9,
        ramPercent: 50,
        ssdUsedBytes: 10e9,
        ssdTotalBytes: 40e9,
        ssdFreeBytes: 30e9,
        ssdPercent: 25,
      },
      {
        ts: 2000,
        ramUsedBytes: 9e9,
        ramTotalBytes: 12e9,
        ramFreeBytes: 3e9,
        ramPercent: 75,
        ssdUsedBytes: 12e9,
        ssdTotalBytes: 40e9,
        ssdFreeBytes: 28e9,
        ssdPercent: 30,
      },
    ],
    { left: 40, top: 10, width: 500, height: 100 },
  );
  assert.equal(chart.coords.length, 2);
  assert.match(chart.ramLinePath, /^M 40 60 L 540 35$/);
  assert.match(chart.ssdLinePath, /^M 40 85 L 540 80$/);
});
