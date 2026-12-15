'use client';

// 月度签约均价走势图（价格详情页）。
//
// 与全览页的区域走势图共用 lib/trend-chart 的几何与刻度实现，视觉一致；
// 这里只负责单序列：y 轴价格刻度、x 轴月份、悬停十字线与数据点提示。

import { useState, type MouseEvent, type TouchEvent } from 'react';
import { axisTicks, nearestIndex, sliceRecentMonths, TREND_RANGES, trendPath, type TrendRangeKey } from '../../lib/trend-chart';
import { monthLabel } from '../../lib/price-freshness';
import { yuanPerSquareMetre } from '../../lib/price-format';
import styles from './PriceDetailPage.module.css';

export interface SignedTrendPoint {
  month: string;
  unit_price_yuan: number;
}

const number = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 0 });

// 高亮点: 卡片/概况引用的那个月份在曲线上要能一眼找到。
export function SignedTrendChart({ points, highlightMonth }: {
  points: SignedTrendPoint[];
  highlightMonth?: string | null;
}) {
  const width = 720;
  const height = 220;
  const [range, setRange] = useState<TrendRangeKey>('12m');
  const [hoverIndex, setHoverIndex] = useState<number | null>(null);
  const months = TREND_RANGES.find(r => r.key === range)?.months ?? 12;
  const windowed = sliceRecentMonths(points, months);
  if (windowed.length < 2) {
    return <p className={styles.empty}>暂无足够历史月度数据（至少需要 2 个月）</p>;
  }
  const prices = windowed.map(point => point.unit_price_yuan);
  const min = Math.min(...prices);
  const max = Math.max(...prices);
  const span = max - min || 1;
  const toX = (index: number) => (index / (windowed.length - 1)) * width;
  const toY = (price: number) => height - ((price - min) / span) * height;
  const yTicks = [0, 1 / 3, 2 / 3, 1].map(fraction => min + span * fraction);
  const xTicks = axisTicks(windowed.length, 6);
  const path = trendPath(prices, width, height);
  const highlightIndex = highlightMonth
    ? windowed.findIndex(point => point.month === highlightMonth) : -1;
  const hoverPoint = hoverIndex === null ? null : windowed[hoverIndex];
  const hoverPercent = hoverIndex === null ? 0 : (hoverIndex / (windowed.length - 1)) * 100;
  const hoverSide = hoverIndex === null ? 'center'
    : hoverIndex <= (windowed.length - 1) * 0.2 ? 'left'
      : hoverIndex >= (windowed.length - 1) * 0.8 ? 'right' : 'center';

  const locate = (clientX: number, target: SVGSVGElement) => {
    const rect = target.getBoundingClientRect();
    setHoverIndex(nearestIndex(rect.width ? (clientX - rect.left) / rect.width : 0, windowed.length));
  };
  const onMove = (event: MouseEvent<SVGSVGElement>) => locate(event.clientX, event.currentTarget);
  const onTouch = (event: TouchEvent<SVGSVGElement>) => {
    const touch = event.touches[0];
    if (touch) locate(touch.clientX, event.currentTarget);
  };
  const first = windowed[0];
  const last = windowed[windowed.length - 1];
  const change = (last.unit_price_yuan / first.unit_price_yuan - 1) * 100;

  return <div className={styles.chart}>
    <div className={styles.chartToolbar}>
      <span className={styles.chartUnit}>元/㎡</span>
      <span className={styles.rangeSwitch} role="group" aria-label="时间范围">
        {TREND_RANGES.map(option => <button key={option.key} type="button"
          aria-pressed={range === option.key}
          className={range === option.key ? styles.rangeActive : undefined}
          onClick={() => { setRange(option.key); setHoverIndex(null); }}>{option.label}</button>)}
      </span>
    </div>
    <div className={styles.chartFrame}>
      <div className={styles.chartYAxis} aria-hidden="true">
        {yTicks.slice().reverse().map(price => <span key={price}>{number.format(Math.round(price / 100) * 100)}</span>)}
      </div>
      <div className={styles.chartPlot}>
        <svg width="100%" viewBox={`0 0 ${width} ${height}`} role="img"
          aria-label={`签约均价走势，${windowed.length} 个月（${first.month} ~ ${last.month}），区间 ${number.format(min)} 至 ${number.format(max)} 元/㎡`}
          onMouseMove={onMove} onMouseLeave={() => setHoverIndex(null)}
          onTouchStart={onTouch} onTouchMove={onTouch}>
          <title>{`签约均价走势；共 ${windowed.length} 个月；首末变化 ${Number.isFinite(change) ? `${change >= 0 ? '+' : ''}${change.toFixed(1)}%` : '—'}`}</title>
          {yTicks.map(price => <line key={price} x1="0" x2={width}
            y1={toY(price)} y2={toY(price)} className={styles.chartGrid} />)}
          {hoverIndex !== null && <line x1={toX(hoverIndex)} x2={toX(hoverIndex)} y1="0" y2={height}
            className={styles.chartCrosshair} />}
          <path d={path} fill="none" stroke="#17664e" strokeWidth="2" />
          {windowed.map((point, index) => index === 0 || index === windowed.length - 1
            ? <circle key={point.month} cx={toX(index)} cy={toY(point.unit_price_yuan)}
              r={index === windowed.length - 1 ? 2.5 : 2}
              fill={index === windowed.length - 1 ? '#17664e' : '#fff'}
              stroke="#17664e" strokeWidth="1" />
            : null)}
          {/* 引用月份: 卡片/概况里的那个月必须在曲线上可定位 */}
          {highlightIndex >= 0 && <circle cx={toX(highlightIndex)} cy={toY(windowed[highlightIndex].unit_price_yuan)}
            r="5" fill="none" stroke="#DE8F0E" strokeWidth="2">
            <title>概况引用月份 {windowed[highlightIndex].month}</title>
          </circle>}
          {hoverPoint && <circle cx={toX(hoverIndex!)} cy={toY(hoverPoint.unit_price_yuan)}
            r="5.5" fill="#17664e" stroke="#fff" strokeWidth="2" />}
        </svg>
        {hoverPoint && <div className={styles.chartTooltip} data-side={hoverSide} style={{ left: `${hoverPercent}%` }}>
          <strong>{monthLabel(hoverPoint.month) ?? hoverPoint.month}</strong>
          <span className={styles.tooltipRow}>{yuanPerSquareMetre(hoverPoint.unit_price_yuan)} 元/㎡</span>
        </div>}
        <div className={styles.chartXAxis} aria-hidden="true">
          {xTicks.map(index => <span key={windowed[index].month}
            style={{ left: `${(index / (windowed.length - 1)) * 100}%` }}
            data-side={index === 0 ? 'left' : index === windowed.length - 1 ? 'right' : 'center'}>
            {windowed[index].month}
          </span>)}
        </div>
      </div>
    </div>
    <p className={styles.note}>
      每个点为该月透明售房网公开的签约均价，同月多次采集取最新一次。缺口月份不插值，避免编造未采集的月份。
    </p>
  </div>;
}
