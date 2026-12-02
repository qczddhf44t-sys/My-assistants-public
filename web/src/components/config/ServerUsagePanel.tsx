import { useCallback, useEffect, useId, useRef, useState, type MouseEvent as ReactMouseEvent } from 'react';
import { configApi, type ServerMetricsPayload, type ServerMetricsRange } from '../../lib/configApi';
import {
  SERVER_METRICS_RANGES,
  computeChartCoords,
  formatAxisTime,
  formatStorageBytes,
  formatUptime,
  usageTone,
} from '../../lib/serverMetrics';
import { Segmented } from './ui';

const CHART_BOX = { left: 40, top: 14, width: 546, height: 136 };
const Y_TICKS = [100, 75, 50, 25, 0];

export function ServerUsagePanel() {
  const uid = useId().replace(/:/g, '');
  const [range, setRange] = useState<ServerMetricsRange>('1d');
  const [data, setData] = useState<ServerMetricsPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [hoverIndex, setHoverIndex] = useState<number | null>(null);
  const svgRef = useRef<SVGSVGElement | null>(null);

  const fetchMetrics = useCallback(
    async (targetRange: ServerMetricsRange, signal?: AbortSignal) => {
      try {
        const res = await configApi.serverMetrics(targetRange, signal);
        if (!signal?.aborted) {
          setData(res);
          setError(null);
        }
      } catch (e) {
        if (!signal?.aborted) {
          setError((e as Error).message || 'Could not load server usage.');
        }
      } finally {
        if (!signal?.aborted) {
          setLoading(false);
        }
      }
    },
    [],
  );

  useEffect(() => {
    const ctrl = new AbortController();
    setLoading(true);
    void fetchMetrics(range, ctrl.signal);
    const timer = setInterval(() => {
      void fetchMetrics(range, ctrl.signal);
    }, 5000);
    return () => {
      ctrl.abort();
      clearInterval(timer);
    };
  }, [range, fetchMetrics]);

  const live = data?.live;
  const points = data?.points ?? (live ? [live] : []);
  const chart = computeChartCoords(points, CHART_BOX);
  const activeCoord =
    hoverIndex !== null && chart.coords[hoverIndex]
      ? chart.coords[hoverIndex]
      : chart.coords[chart.coords.length - 1] ?? null;

  const handleSvgMove = (e: ReactMouseEvent<SVGSVGElement>) => {
    if (!svgRef.current || chart.coords.length === 0) return;
    const rect = svgRef.current.getBoundingClientRect();
    if (rect.width <= 0) return;
    const relX = ((e.clientX - rect.left) / rect.width) * 600;
    let bestIdx = 0;
    let bestDist = Infinity;
    for (let i = 0; i < chart.coords.length; i++) {
      const dist = Math.abs(chart.coords[i].x - relX);
      if (dist < bestDist) {
        bestDist = dist;
        bestIdx = i;
      }
    }
    setHoverIndex(bestIdx);
  };

  const ramTone = usageTone(live?.ramPercent ?? 0);
  const ssdTone = usageTone(live?.ssdPercent ?? 0);
  const firstPoint = points[0];
  const midPoint = points[Math.floor(points.length / 2)];
  const lastPoint = points[points.length - 1];

  return (
    <section className="cfg-section" aria-label="Oracle server usage">
      <div className="cfg-section__label">Oracle server usage (RAM &amp; SSD)</div>
      <div className="cfg-card server-usage-card">
        <div className="server-usage__header">
          <div className="server-usage__title-wrap">
            <span className="server-usage__live-pill">
              <span className="server-usage__live-dot" aria-hidden />
              Live
            </span>
            <span className="cfg-row__title">Oracle server resources</span>
            {data?.host && (
              <span className="cfg-row__sub">
                {data.host.arch} · {data.host.cpuCount} CPU{data.host.cpuCount === 1 ? '' : 's'} · up {formatUptime(data.host.uptimeSeconds)}
              </span>
            )}
          </div>
          <button
            type="button"
            className="cfg-btn cfg-btn--secondary"
            disabled={loading}
            onClick={() => {
              setLoading(true);
              void fetchMetrics(range);
            }}
          >
            {loading && !data ? 'Loading…' : 'Refresh'}
          </button>
        </div>

        {error && <div className="cfg-error cfg-error--inset" role="alert">{error}</div>}

        {/* Live RAM & SSD usage meters */}
        <div className="server-usage__meters">
          <div className="server-usage__meter" data-testid="server-ram-meter">
            <div className="server-usage__meter-head">
              <span className="server-usage__meter-label">
                <span className="server-usage__dot is-ram" aria-hidden />
                RAM usage
              </span>
              <strong className={`server-usage__meter-pct is-${ramTone}`}>
                {live ? `${live.ramPercent.toFixed(1)}%` : '—'}
              </strong>
            </div>
            <div
              className="server-usage__track"
              role="progressbar"
              aria-label="Live RAM usage"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={live ? Math.round(live.ramPercent) : 0}
            >
              <span
                className={`server-usage__fill is-ram is-${ramTone}`}
                style={{ width: `${Math.min(100, Math.max(0, live?.ramPercent ?? 0))}%` }}
              />
            </div>
            <div className="server-usage__meter-sub">
              {live
                ? `${formatStorageBytes(live.ramUsedBytes)} / ${formatStorageBytes(live.ramTotalBytes)} used · ${formatStorageBytes(live.ramFreeBytes)} free`
                : 'Measuring RAM…'}
            </div>
          </div>

          <div className="server-usage__meter" data-testid="server-ssd-meter">
            <div className="server-usage__meter-head">
              <span className="server-usage__meter-label">
                <span className="server-usage__dot is-ssd" aria-hidden />
                SSD usage
              </span>
              <strong className={`server-usage__meter-pct is-${ssdTone}`}>
                {live ? `${live.ssdPercent.toFixed(1)}%` : '—'}
              </strong>
            </div>
            <div
              className="server-usage__track"
              role="progressbar"
              aria-label="Live SSD usage"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={live ? Math.round(live.ssdPercent) : 0}
            >
              <span
                className={`server-usage__fill is-ssd is-${ssdTone}`}
                style={{ width: `${Math.min(100, Math.max(0, live?.ssdPercent ?? 0))}%` }}
              />
            </div>
            <div className="server-usage__meter-sub">
              {live
                ? `${formatStorageBytes(live.ssdUsedBytes)} / ${formatStorageBytes(live.ssdTotalBytes)} used · ${formatStorageBytes(live.ssdFreeBytes)} free`
                : 'Measuring SSD…'}
            </div>
          </div>
        </div>

        {/* History Graph underneath with 1 day / 1 week / 1 month selector */}
        <div className="server-usage__graph-section">
          <div className="server-usage__graph-bar">
            <div className="server-usage__legend">
              <span className="server-usage__graph-title">Usage history</span>
              <span className="server-usage__legend-item">
                <span className="server-usage__dot is-ram" aria-hidden /> RAM %
              </span>
              <span className="server-usage__legend-item">
                <span className="server-usage__dot is-ssd" aria-hidden /> SSD %
              </span>
            </div>
            <Segmented
              label="Server usage history range"
              value={range}
              options={SERVER_METRICS_RANGES}
              onChange={(next) => {
                setHoverIndex(null);
                setRange(next);
              }}
            />
          </div>

          {activeCoord && (
            <div className="server-usage__readout" aria-live="polite">
              <span className="server-usage__readout-time">
                {hoverIndex !== null ? new Date(activeCoord.point.ts).toLocaleString() : 'Current sample'}
              </span>
              <span className="server-usage__readout-val">
                <span className="server-usage__dot is-ram" aria-hidden />
                RAM <b>{activeCoord.point.ramPercent.toFixed(1)}%</b> ({formatStorageBytes(activeCoord.point.ramUsedBytes)})
              </span>
              <span className="server-usage__readout-val">
                <span className="server-usage__dot is-ssd" aria-hidden />
                SSD <b>{activeCoord.point.ssdPercent.toFixed(1)}%</b> ({formatStorageBytes(activeCoord.point.ssdUsedBytes)})
              </span>
            </div>
          )}

          <div className="server-usage__chart-wrap">
            <svg
              ref={svgRef}
              className="server-usage__svg"
              viewBox="0 0 600 176"
              role="img"
              aria-label={`RAM and SSD usage graph over ${range === '1d' ? '1 day' : range === '1w' ? '1 week' : '1 month'}`}
              onMouseMove={handleSvgMove}
              onMouseLeave={() => setHoverIndex(null)}
            >
              <defs>
                <linearGradient id={`ram-grad-${uid}`} x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stopColor="#3B82F6" stopOpacity="0.28" />
                  <stop offset="100%" stopColor="#3B82F6" stopOpacity="0.02" />
                </linearGradient>
                <linearGradient id={`ssd-grad-${uid}`} x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stopColor="#10B981" stopOpacity="0.24" />
                  <stop offset="100%" stopColor="#10B981" stopOpacity="0.02" />
                </linearGradient>
              </defs>

              {/* Horizontal grid lines & Y axis labels */}
              {Y_TICKS.map((pct) => {
                const y = CHART_BOX.top + CHART_BOX.height - (pct / 100) * CHART_BOX.height;
                return (
                  <g key={pct}>
                    <line
                      x1={CHART_BOX.left}
                      y1={y}
                      x2={CHART_BOX.left + CHART_BOX.width}
                      y2={y}
                      className="server-usage__grid-line"
                    />
                    <text x={CHART_BOX.left - 6} y={y + 3.5} textAnchor="end" className="server-usage__axis-label">
                      {pct}%
                    </text>
                  </g>
                );
              })}

              {/* SSD area + line */}
              {chart.ssdAreaPath && <path d={chart.ssdAreaPath} fill={`url(#ssd-grad-${uid})`} />}
              {chart.ssdLinePath && (
                <path
                  d={chart.ssdLinePath}
                  fill="none"
                  stroke="#10B981"
                  strokeWidth={2}
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              )}

              {/* RAM area + line */}
              {chart.ramAreaPath && <path d={chart.ramAreaPath} fill={`url(#ram-grad-${uid})`} />}
              {chart.ramLinePath && (
                <path
                  d={chart.ramLinePath}
                  fill="none"
                  stroke="#3B82F6"
                  strokeWidth={2}
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              )}

              {/* Active / hovered point guideline and markers */}
              {activeCoord && (
                <g>
                  <line
                    x1={activeCoord.x}
                    y1={CHART_BOX.top}
                    x2={activeCoord.x}
                    y2={CHART_BOX.top + CHART_BOX.height}
                    className="server-usage__cursor-line"
                  />
                  <circle cx={activeCoord.x} cy={activeCoord.ssdY} r={4} fill="#10B981" stroke="var(--color-bg-pane)" strokeWidth={1.5} />
                  <circle cx={activeCoord.x} cy={activeCoord.ramY} r={4} fill="#3B82F6" stroke="var(--color-bg-pane)" strokeWidth={1.5} />
                </g>
              )}

              {/* X-axis timestamps */}
              {firstPoint && (
                <text x={CHART_BOX.left} y={168} textAnchor="start" className="server-usage__axis-label">
                  {formatAxisTime(firstPoint.ts, range)}
                </text>
              )}
              {midPoint && points.length > 2 && (
                <text x={CHART_BOX.left + CHART_BOX.width / 2} y={168} textAnchor="middle" className="server-usage__axis-label">
                  {formatAxisTime(midPoint.ts, range)}
                </text>
              )}
              {lastPoint && (
                <text x={CHART_BOX.left + CHART_BOX.width} y={168} textAnchor="end" className="server-usage__axis-label">
                  Now ({formatAxisTime(lastPoint.ts, range)})
                </text>
              )}
            </svg>
          </div>

          {data?.stats && (
            <div className="server-usage__footer">
              <span>
                RAM avg <b>{data.stats.ramAvgPercent.toFixed(1)}%</b> · peak <b>{data.stats.ramPeakPercent.toFixed(1)}%</b>
              </span>
              <span>
                SSD avg <b>{data.stats.ssdAvgPercent.toFixed(1)}%</b> · peak <b>{data.stats.ssdPeakPercent.toFixed(1)}%</b>
              </span>
              <span>
                {data.stats.sampleCount.toLocaleString()} sample{data.stats.sampleCount === 1 ? '' : 's'} · {data.retentionDays}d history kept
              </span>
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
