'use client';

// 小区租售比走势卡（12-14）：历史租金 run + 当时点签约价回放重建的曲线。
// 口径与当前页一致（90–144㎡、全部房型合并）；点悬浮显示样本数与所用售价。
// 降级点（样本 <3、售价过期）正常画但加浅色标记，不静默丢弃。

import { useEffect, useState } from 'react';
import {
  axisTicks, nearestIndex, TREND_RANGES, trendPath, type TrendRangeKey,
} from '../../lib/trend-chart';
import { yuanPerSquareMetre } from '../../lib/price-format';
import styles from './YieldTrendChart.module.css';

export interface YieldHistoryPoint {
  date: string;
  rent_to_sale_ratio: number | null;
  annualized_gross_yield_pct: number | null;
  sample_count: number;
  sale_price_yuan: number;
  sale_month: string | null;
  sale_captured_at: string | null;
  degraded: string[] | null;
}

type SeriesKey = 'ratio' | 'yield';

const SERIES: Record<SeriesKey, { label: string; unit: (point: YieldHistoryPoint) => string }> = {
  ratio: { label: '月租售比', unit: point => `1:${point.rent_to_sale_ratio?.toFixed(1) ?? '—'}` },
  yield: { label: '年化毛收益', unit: point => `${point.annualized_gross_yield_pct?.toFixed(2) ?? '—'}%` },
};

// 降级原因 → 人话。
const DEGRADED_LABELS: Record<string, string> = {
  insufficient_samples: '样本不足 3 套',
  stale_sale_price: '所用售价超过 30 天时效',
};

export function YieldTrendChartContent({ points, available, loading, error, onRetry }: {
  points?: YieldHistoryPoint[];
  available?: boolean;
  loading?: boolean;
  error?: string;
  onRetry?: () => void;
}) {
  const [series, setSeries] = useState<SeriesKey>('ratio');
  const [range, setRange] = useState<TrendRangeKey>('12m');
  const [hoverIndex, setHoverIndex] = useState<number | null>(null);
  if (loading) return <p className={styles.empty} role="status">正在加载租售比历史…</p>;
  if (error) return <div className={styles.empty} role="alert">{error}
    {onRetry && <button type="button" onClick={onRetry}>重试</button>}</div>;
  if (!available || !points?.length) return <p className={styles.empty}>暂无租金采集历史</p>;

  const monthsWindow = TREND_RANGES.find(option => option.key === range)?.months ?? 12;
  // 窗口按点数切片：点密度即采集频率，取最后 N 个月的点。
  const cutoff = monthsWindow > 0 && points.length
    ? monthsBack(points[points.length - 1].date, monthsWindow) : null;
  const windowed = cutoff ? points.filter(point => point.date.slice(0, 7) >= cutoff) : points;
  const shown = windowed.length >= 2 ? windowed : points; // 点太少时退回全部，避免画不出线
  const values = shown.map(point => series === 'ratio'
    ? point.rent_to_sale_ratio : point.annualized_gross_yield_pct)
    .filter((value): value is number => value != null);
  if (values.length < 2) return <p className={styles.empty}>租售比历史点不足（至少 2 个采集点才能画线）</p>;

  const width = 680;
  const height = 180;
  const min = Math.min(...values);
  const max = Math.max(...values);
  const span = max - min || 1;
  const toY = (value: number) => height - ((value - min) / span) * height;
  const toX = (index: number) => (index / (values.length - 1)) * width;
  const xTicks = axisTicks(values.length, 6);
  const hover = hoverIndex == null ? null : shown[hoverIndex];
  const hoverSide = hoverIndex == null ? 'center'
    : hoverIndex <= (values.length - 1) * 0.2 ? 'left'
      : hoverIndex >= (values.length - 1) * 0.8 ? 'right' : 'center';
  const yTicks = [0, 0.5, 1].map(fraction => min + span * fraction);
  return <div className={styles.chart}>
    <div className={styles.toolbar}>
      <span className={styles.seriesSwitch} role="group" aria-label="指标切换">
        {(Object.keys(SERIES) as SeriesKey[]).map(key => <button key={key} type="button"
          aria-pressed={series === key}
          className={series === key ? styles.active : undefined}
          onClick={() => setSeries(key)}>{SERIES[key].label}</button>)}
      </span>
      <span className={styles.rangeSwitch} role="group" aria-label="时间范围">
        {TREND_RANGES.map(option => <button key={option.key} type="button"
          aria-pressed={range === option.key}
          className={range === option.key ? styles.active : undefined}
          onClick={() => { setRange(option.key); setHoverIndex(null); }}>{option.label}</button>)}
      </span>
    </div>
    <div className={styles.plot}>
      <svg width="100%" viewBox={`0 0 ${width} ${height}`} role="img"
        aria-label={`租售比历史（${SERIES[series].label}），共 ${values.length} 个采集点`}
        onMouseMove={event => {
          const rect = event.currentTarget.getBoundingClientRect();
          setHoverIndex(nearestIndex(rect.width ? (event.clientX - rect.left) / rect.width : 0, values.length));
        }}
        onMouseLeave={() => setHoverIndex(null)}
        onTouchStart={event => {
          const touch = event.touches[0];
          if (!touch) return;
          const rect = event.currentTarget.getBoundingClientRect();
          setHoverIndex(nearestIndex(rect.width ? (touch.clientX - rect.left) / rect.width : 0, values.length));
        }}>
        {yTicks.map(value => <line key={value} x1="0" x2={width} y1={toY(value)} y2={toY(value)}
          className={styles.grid} />)}
        <path d={trendPath(values, width, height)} fill="none" stroke="currentColor" strokeWidth="2" />
        {/* 终点实心；降级点加浅色描边圈 */}
        <circle cx={toX(values.length - 1)} cy={toY(values[values.length - 1])} r="3.5" fill="currentColor" />
        {shown.map((point, index) => point.degraded && values[index] != null && (
          <circle key={point.date} cx={toX(index)} cy={toY(values[index])} r="6"
            fill="none" stroke="currentColor" strokeWidth="1" opacity="0.35" />
        ))}
      </svg>
      <div className={styles.xAxis} aria-hidden="true">
        {xTicks.map(index => <span key={index}
          style={{ left: `${(index / (values.length - 1)) * 100}%` }}>{shown[index].date.slice(0, 10)}</span>)}
      </div>
      {hover && <div className={styles.tooltip} data-side={hoverSide}
        style={{ left: `${((hoverIndex ?? 0) / (values.length - 1)) * 100}%` }}>
        <strong>{hover.date.slice(0, 10)}</strong>
        <span>{SERIES[series].label} {SERIES[series].unit(hover)}</span>
        <span>{hover.sample_count} 个租金样本</span>
        <span>售价 {yuanPerSquareMetre(hover.sale_price_yuan)} 元/㎡（{hover.sale_month ?? '月份未知'}采集）</span>
        {hover.degraded?.map(reason => <span key={reason}
          className={styles.degradedTag}>{DEGRADED_LABELS[reason] ?? reason}</span>)}
      </div>}
    </div>
    <p className={styles.note}>
      曲线由历史租金采集回放重建：每个采集点用当次租金样本与当时点最新签约均价重算，
      口径与当前页一致（90–144㎡、全部房型合并）。历史 run 数即曲线点数上限；
      法拍/挂牌与租金样本并非同套房，未扣除空置、税费及维护成本。
    </p>
  </div>;
}

function monthsBack(date: string, months: number): string {
  const year = Number(date.slice(0, 4));
  const month = Number(date.slice(5, 7));
  const index = year * 12 + month - 1 - months;
  const nextYear = Math.floor(index / 12);
  const nextMonth = index % 12 + 1;
  return `${String(nextYear).padStart(4, '0')}-${String(nextMonth).padStart(2, '0')}`;
}

export default function YieldTrendChart({ communityId }: { communityId: string }) {
  const [state, setState] = useState<{
    key: string; points?: YieldHistoryPoint[]; available?: boolean; error?: string;
  } | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    fetch(`/api/map/communities/${encodeURIComponent(communityId)}/yield-history`,
      { signal: controller.signal, cache: 'no-store' })
      .then(async response => {
        const payload = await response.json();
        if (!response.ok || payload?.success !== true) throw new Error(payload?.detail ?? '租售比历史暂时不可用');
        return payload.data as { available: boolean; points: YieldHistoryPoint[] };
      })
      .then(data => { if (!controller.signal.aborted) setState({ key: communityId, ...data }); })
      .catch((requestError: Error) => {
        if (!controller.signal.aborted) setState({ key: communityId, error: requestError.message || '租售比历史暂时不可用' });
      });
    return () => controller.abort();
  }, [communityId, attempt]);
  const current = state?.key === communityId ? state : null;
  return <YieldTrendChartContent points={current?.points} available={current?.available}
    loading={current === null} error={current?.error}
    onRetry={() => setAttempt(value => value + 1)} />;
}
