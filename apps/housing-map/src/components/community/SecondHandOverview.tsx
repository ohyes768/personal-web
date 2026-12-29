'use client';

import { useEffect, useState, type MouseEvent, type TouchEvent } from 'react';
import { compareNumericMissingLast } from '../../lib/rental-dashboard';
import { DISTRICTS, type DistrictFilter as District } from '../../lib/coverage';
import { buildDetailUrl } from '../../lib/price-detail-links';
import styles from './SecondHandOverview.module.css';

type Row = {
  district: Exclude<District, 'all'>;
  community_id: string; community_name: string; street: string | null;
  deal_avg_price: number | null; deal_month: string | null; mom_percent: number | null;
  deal_count: number | null; counts_captured_at: string | null;
  rent_to_sale_ratio: number | null; rent_sample_count: number | null; rent_captured_at: string | null;
  rent_stale?: boolean;
  price_trend?: { month: string; avg_price: number }[];
};
type Overview = {
  month: string | null;
  streets: { name: string; month: string | null; previous_month: string | null;
    current: { avg_price: number | null; community_count: number; deal_count: number | null; captured_date: string | null };
    previous: { avg_price: number | null; community_count: number; deal_count: number | null; captured_date: string | null };
    mom_percent?: number | null }[];
  rows: Row[];
  latest_signings?: { month: string; total: number; mom_percent: number | null; captured_date: string | null } | null;
  region_trend?: { month: string; avg_price: number; community_count: number }[];
  street_trends?: { name: string; points: { month: string; avg_price: number; community_count: number }[] }[];
};
type SortKey = 'deal_avg_price' | 'mom_percent' | 'deal_count' | 'rent_to_sale_ratio';
type Direction = 'asc' | 'desc';
const columns: { key: SortKey; name: string }[] = [
  { key: 'deal_avg_price', name: '成交均价' }, { key: 'mom_percent', name: '环比' },
  { key: 'deal_count', name: '近 30 日签约套数' }, { key: 'rent_to_sale_ratio', name: '月租售比' },
];
const number = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 0 });
// 带 ▲▼/颜色表达方向的场景用无符号格式, 避免「▼ +12.2%」这种自相矛盾。
const magnitude = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2 });
const shanghaiDate = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' });

function captureDate(value: string) {
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? shanghaiDate.format(timestamp) : '—';
}

// 折线几何与时间轴工具已抽到 lib/trend-chart，价格详情页共用同一套实现；
// 这里保留同名再导出，既有消费方与测试无需改动。
import { trendPath, nearestIndex, axisTicks, sliceRecentMonths, TREND_RANGES, type TrendRangeKey } from '../../lib/trend-chart';
export { trendPath, nearestIndex, axisTicks, sliceRecentMonths };

function Sparkline({ trend }: { trend: { month: string; avg_price: number }[] }) {
  const width = 120;
  const height = 28;
  const path = trendPath(trend.map(point => point.avg_price), width, height);
  if (!path) return <span className={styles.trendEmpty}>—</span>;
  const first = trend[0];
  const last = trend[trend.length - 1];
  const label = `${trend.length} 个月（${first.month} ~ ${last.month}）均价走势，最近 ${last.month} ${number.format(last.avg_price)} 元/㎡`;
  const prices = trend.map(point => point.avg_price);
  const min = Math.min(...prices);
  const max = Math.max(...prices);
  const range = (max - min) || 1;
  const yOf = (price: number) => height - ((price - min) / range) * height;
  const xOf = (index: number) => (index / (trend.length - 1)) * width;
  // 最高/最低点位置: 只在多于 2 个点时标, 否则与首末端点重复。
  const maxIndex = prices.indexOf(max);
  const minIndex = prices.indexOf(min);
  const markExtremes = trend.length > 2;
  // 区间涨跌: 末值相对首值。首值即区间起点, 百分比按绝对值展示, 方向由颜色与箭头表达。
  const change = (last.avg_price / first.avg_price - 1) * 100;
  const changeText = Number.isFinite(change)
    ? `${change >= 0 ? '▲' : '▼'} ${magnitude.format(Math.abs(change))}%` : '—';
  return <span className={styles.sparklineCell}>
    <svg className={styles.sparkline} width={width} height={height} viewBox={`0 0 ${width} ${height}`}
      role="img" aria-label={label}>
      <title>{`${label}；区间 ${number.format(min)} ~ ${number.format(max)} 元/㎡`}</title>
      <path d={path} fill="none" stroke="currentColor" strokeWidth="1.5" />
      {/* 最高/最低点小竖线: 冲高回落这类走势不被首末点误导 */}
      {markExtremes && maxIndex !== minIndex && <>
        <line x1={xOf(maxIndex)} x2={xOf(maxIndex)} y1={yOf(max) - 4} y2={yOf(max) + 4}
          className={styles.sparkExtreme} />
        <line x1={xOf(minIndex)} x2={xOf(minIndex)} y1={yOf(min) - 4} y2={yOf(min) + 4}
          className={styles.sparkExtreme} />
      </>}
      {/* 首末端点: 起点空心, 终点实心, 指明走势起止 */}
      <circle cx={0} cy={yOf(first.avg_price)} r="2" fill="#fff" stroke="currentColor" strokeWidth="1" />
      <circle cx={width} cy={yOf(last.avg_price)} r="2.5" fill="currentColor" />
    </svg>
    <span className={`${styles.sparkMeta} ${change >= 0 ? styles.momUp : styles.momDown}`}>
      {changeText}<small> · {trend.length} 个月</small>
    </span>
  </span>;
}

// 区域走势图: 每条线一个街道, 同月收录小区等权平均; 参与小区数逐月不同, 只作趋势参考。
const STREET_COLORS: Record<string, string> = {
  西兴: '#17664e', 长河: '#3B76D2', 浦沿: '#D94F7E', 滨盛: '#DE8F0E',
  盈丰: '#8148bd', 北干: '#008f9c', 城厢: '#ad4828', 闻堰: '#737e19',
};

type TrendPoint = { month: string; avg_price: number; community_count: number };
type StreetTrend = { name: string; points: TrendPoint[] };

type RangeKey = TrendRangeKey;

function MultiStreetTrendChart({ trends }: { trends: StreetTrend[] }) {
  const width = 720;
  const height = 200;
  const [hovered, setHovered] = useState<string | null>(null);       // 图例悬停高亮的街道
  const [hoverIndex, setHoverIndex] = useState<number | null>(null); // 十字线所在月份下标
  const [range, setRange] = useState<RangeKey>('12m');
  const monthsWindow = TREND_RANGES.find(r => r.key === range)?.months ?? 12;
  const windowed = trends.map(t => ({ ...t, points: sliceRecentMonths(t.points, monthsWindow) }));
  const active = windowed.filter(t => t.points.length >= 2);
  if (!active.length) return <p className={styles.empty}>暂无区域月度均价数据</p>;
  // 所有线共用一个价格标尺, 保证线与线之间的高低可比较。
  const allPrices = active.flatMap(t => t.points.map(point => point.avg_price));
  const min = Math.min(...allPrices);
  const max = Math.max(...allPrices);
  const span = max - min || 1;
  // 各线月份不对齐(小区断更月份不同), x 按全局月索引定位保证时间轴一致。
  // Array.from 而非 [...new Set]: 测试环境的 TS ES5 降级 polyfill 对 Set 展开会得到空数组。
  const months = Array.from(new Set(active.flatMap(t => t.points.map(point => point.month)))).sort();
  const monthIndex = new Map(months.map((m, i) => [m, i]));
  const toX = (month: string) => (monthIndex.get(month)! / (months.length - 1)) * width;
  const toY = (price: number) => height - ((price - min) / span) * height;
  // Y 轴 4 档刻度(最低 ~ 最高), 与横向网格线一一对应; 单位只在轴标题出现一次。
  const yTicks = [0, 1 / 3, 2 / 3, 1].map(fraction => min + span * fraction);
  const xTicks = axisTicks(months.length, 6);
  const hoverMonth = hoverIndex === null ? null : months[hoverIndex];
  const hoverX = hoverIndex === null ? null : (hoverIndex / (months.length - 1)) * width;
  const hoverPercent = hoverIndex === null ? 0 : (hoverIndex / (months.length - 1)) * 100;
  const hoverSide = hoverIndex === null ? 'center'
    : hoverIndex <= (months.length - 1) * 0.2 ? 'left'
      : hoverIndex >= (months.length - 1) * 0.8 ? 'right' : 'center';
  // 鼠标与触摸共用同一套定位: 取触点/指针在图上的水平比例。
  const locate = (clientX: number, target: SVGSVGElement) => {
    const rect = target.getBoundingClientRect();
    setHoverIndex(nearestIndex(rect.width ? (clientX - rect.left) / rect.width : 0, months.length));
  };
  const onMove = (event: MouseEvent<SVGSVGElement>) => locate(event.clientX, event.currentTarget);
  const onTouch = (event: TouchEvent<SVGSVGElement>) => {
    const touch = event.touches[0];
    if (touch) locate(touch.clientX, event.currentTarget);
  };
  const clearHover = () => { setHoverIndex(null); setHovered(null); };
  const legendFor = hovered ? active.filter(t => t.name === hovered) : active;
  return <div className={styles.regionChart}>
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
          aria-label={`区域月度均价走势，共 ${months.length} 个月，${active.length} 个街道`}
          onMouseMove={onMove} onMouseLeave={clearHover}
          onTouchStart={onTouch} onTouchMove={onTouch}>
          {yTicks.map(price => <line key={price} x1="0" x2={width}
            y1={toY(price)} y2={toY(price)} className={styles.chartGrid} />)}
          {hoverX !== null && <line x1={hoverX} x2={hoverX} y1="0" y2={height} className={styles.chartCrosshair} />}
          {active.map(t => {
            const color = STREET_COLORS[t.name] ?? '#17664e';
            const dimmed = hovered !== null && hovered !== t.name;
            const coords = t.points.map(p => `${toX(p.month).toFixed(1)},${toY(p.avg_price).toFixed(1)}`);
            const last = t.points[t.points.length - 1];
            const point = hoverMonth ? t.points.find(p => p.month === hoverMonth) : undefined;
            return <g key={t.name} className={styles.chartLine}>
              <path d={`M${coords.join(' L')}`} fill="none" stroke={color}
                strokeWidth={hovered === t.name ? 3 : 2} opacity={dimmed ? 0.25 : 1} />
              {/* 终点实心标记: 指明每条线最新数据点位置 */}
              <circle cx={toX(last.month)} cy={toY(last.avg_price)} r={hovered === t.name ? 4 : 3}
                fill={color} opacity={dimmed ? 0.25 : 1} />
              {/* 选点: 当前十字线月份上的数据点放大并加白边 */}
              {point && <circle cx={toX(point.month)} cy={toY(point.avg_price)} r="5.5"
                fill={color} stroke="#fff" strokeWidth="2" opacity={dimmed ? 0.4 : 1} />}
            </g>;
          })}
        </svg>
        {hoverMonth && <div className={styles.chartTooltip} data-side={hoverSide} style={{ left: `${hoverPercent}%` }}>
          <strong>{hoverMonth}</strong>
          {active.map(t => {
            const point = t.points.find(p => p.month === hoverMonth);
            return <span key={t.name} className={styles.tooltipRow}>
              <i style={{ background: STREET_COLORS[t.name] ?? '#17664e' }} />
              {t.name} {point ? `${number.format(point.avg_price)} 元/㎡ · ${point.community_count} 个小区` : '无数据'}
            </span>;
          })}
        </div>}
      </div>
      <div className={styles.chartXAxis} aria-hidden="true">
        {xTicks.map(index => <span key={months[index]} style={{ left: `${(index / (months.length - 1)) * 100}%` }}
          data-side={index === 0 ? 'left' : index === months.length - 1 ? 'right' : 'center'}>{months[index]}</span>)}
      </div>
    </div>
    <div className={styles.legend}>
      {legendFor.map(t => {
        const last = t.points[t.points.length - 1];
        return <span key={t.name}
          className={`${styles.legendItem} ${hovered && hovered !== t.name ? styles.legendDimmed : ''}`}
          title={`${last.month} · ${last.community_count} 个小区参与`}
          onMouseEnter={() => setHovered(t.name)} onMouseLeave={() => setHovered(null)}>
          <i style={{ background: STREET_COLORS[t.name] ?? '#17664e' }} />
          {t.name} <strong>{number.format(last.avg_price)}</strong>
        </span>;
      })}
    </div>
    <p className={styles.note}>各月为当月有成交价小区的等权平均，参与小区数逐月不同，仅作趋势参考。鼠标或手指移入图表可查看各街道当月数值，悬停图例可高亮单条街道。</p>
  </div>;
}

// 快捷筛选: 只看有价 / 只看待确认街道 / 价格区间。
type QuickFilter = 'all' | 'priced' | 'pending' | 'under3w' | '3w5w' | 'over5w';

export function matchesQuickFilter(row: Row, filter: QuickFilter): boolean {
  switch (filter) {
    case 'priced': return row.deal_avg_price !== null;
    case 'pending': return row.street === null;
    case 'under3w': return row.deal_avg_price !== null && row.deal_avg_price < 30000;
    case '3w5w': return row.deal_avg_price !== null && row.deal_avg_price >= 30000 && row.deal_avg_price < 50000;
    case 'over5w': return row.deal_avg_price !== null && row.deal_avg_price >= 50000;
    default: return true;
  }
}

const QUICK_FILTERS: { key: QuickFilter; label: string }[] = [
  { key: 'all', label: '全部' },
  { key: 'priced', label: '只看有价' },
  { key: 'pending', label: '待确认街道' },
];
// F16: 价格档从按钮改下拉, 快捷筛选一行从 6 个降到 3 按钮 + 1 下拉
const PRICE_BANDS: { value: QuickFilter; label: string }[] = [
  { value: 'all', label: '全部价格' },
  { value: 'under3w', label: '3 万以下' },
  { value: '3w5w', label: '3-5 万' },
  { value: 'over5w', label: '5 万以上' },
];

export function filterOverviewRows(rows: Row[], query: string, street: string | null, key: SortKey, direction: Direction, quick: QuickFilter = 'all') {
  const term = query.trim().toLocaleLowerCase('zh-CN');
  return rows.filter(row => (!street || row.street === street)
    && row.community_name.toLocaleLowerCase('zh-CN').includes(term)
    && matchesQuickFilter(row, quick))
    .sort((a, b) => compareNumericMissingLast(a[key], b[key], direction) || a.community_name.localeCompare(b.community_name, 'zh-CN'));
}

// 环比涨跌色: 涨绿(行情惯例红涨绿跌在 A 股语境反了, 这里跟个人偏好: 正数绿、负数红见仁见智,
// 统一用 涨=红 #c0392b 跌=绿 #1e8e5a 对齐 A 股习惯)。
function MomTag({ value, prefix = '环比', lowSample = false }: { value: number; prefix?: string; lowSample?: boolean }) {
  // 样本少(< 3 个小区)时涨跌不可信: 标灰并加提示, 不用涨跌色误导。
  if (lowSample) {
    return <span className={`${styles.mom} ${styles.momLow}`} title="参与统计的小区少于 3 个，涨跌主要来自样本变化，仅供参考">
      {prefix} {value >= 0 ? '▲' : '▼'} {magnitude.format(Math.abs(value))}%<small className={styles.lowSampleTag}>样本少</small>
    </span>;
  }
  if (value === 0) return <span className={`${styles.mom} ${styles.momFlat}`}>{prefix} 持平</span>;
  const cls = value >= 0 ? styles.momUp : styles.momDown;
  const arrow = value >= 0 ? '▲' : '▼';
  return <span className={`${styles.mom} ${cls}`}>{prefix} {arrow} {magnitude.format(Math.abs(value))}%</span>;
}

function DistrictSwitch({ district, onChange }: { district: District; onChange: (value: District) => void }) {
  return <div className={styles.rangeSwitch} role="group" aria-label="二手房统计区域">
    {DISTRICTS.map(value => <button key={value} type="button"
      aria-pressed={district === value} onClick={() => onChange(value)}>
      {value === 'all' ? '全部' : value}
    </button>)}
  </div>;
}

export function SecondHandOverviewView({ data, district = '滨江', onDistrictChange, onOpenPriceDetail, globalQuery, onGlobalQueryChange }: {
  data: Overview;
  district?: District;
  onDistrictChange?: (value: District) => void;
  // 应用内打开价格详情(签 getSource=signed); 未传时退化为普通锚点跳独立页。
  onOpenPriceDetail?: (communityId: string, month: string | null) => void;
  // F1: 与顶部全局搜索双向同步——两个输入框是同一个查询，不再出现"其中一个被静默忽略"
  globalQuery?: string;
  onGlobalQueryChange?: (value: string) => void;
}) {
  const [street, setStreet] = useState<string | null>(null);
  // F1: 与顶部全局搜索双向同步——两个输入框是同一个查询，不再出现"其中一个被静默忽略"。
  // 外部值变化时在渲染期同步（React 推荐的"props 变化时调整 state"模式），不用 effect。
  const [query, setQuery] = useState(globalQuery ?? '');
  const [prevGlobalQuery, setPrevGlobalQuery] = useState(globalQuery);
  if (globalQuery !== prevGlobalQuery) {
    setPrevGlobalQuery(globalQuery);
    setQuery(globalQuery ?? '');
  }
  const [sort, setSort] = useState<{ key: SortKey; direction: Direction }>({ key: 'deal_avg_price', direction: 'desc' });
  const [quick, setQuick] = useState<QuickFilter>('all');
  // F8: 回到顶部只在真的滚下去之后出现, 首屏不再多一个按钮
  const [scrolled, setScrolled] = useState(false);
  useEffect(() => {
    const onScroll = () => setScrolled(window.scrollY > 400);
    onScroll();
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => window.removeEventListener('scroll', onScroll);
  }, []);
  const rows = filterOverviewRows(data.rows, query, street, sort.key, sort.direction, quick);
  const hasFilter = street !== null || query.trim() !== '' || quick !== 'all';
  const selectSort = (key: SortKey) => setSort(previous => ({ key, direction: previous.key === key && previous.direction === 'desc' ? 'asc' : 'desc' }));
  const signings = data.latest_signings;
  return <main className={styles.overview}>
    <header className={styles.header}>
      <h1>二手房全览</h1>
      {onDistrictChange && <DistrictSwitch district={district} onChange={onDistrictChange} />}
      <span className={styles.headerMeta}>
        数据来源：透明售房网 · 区域统计月份：{data.month ?? '—'}
        {signings && <span className={styles.signingsChip}>
          <strong className={styles.signingsTotal}>{number.format(signings.total)}<small> 套</small></strong>
          <span className={styles.monthLabel}>近30日签约 · {signings.captured_date ?? signings.month}</span>
          {signings.mom_percent != null && <MomTag value={signings.mom_percent} prefix="" />}
        </span>}
      </span>
    </header>
    <section aria-label="各街道成交概览">
      <p className={styles.note}>
        {district !== '萧山' && '滨江按街道和滨盛板块分组。'}
        {district !== '滨江' && '萧山仅统计与滨江接壤的街道，按小区坐标归属。'}
      </p>
      {/* F6: 全部街道都没有价格与套数时, 一排灰卡没有信息量, 给一句说明 */}
      {data.streets.every(item => item.current.avg_price === null && item.current.deal_count === null
        && item.previous.avg_price === null && item.previous.deal_count === null)
        ? <p className={styles.empty}>各街道本月都还没有成交价与签约套数数据，下方明细表仍可按小区查看。</p>
        : <div className={styles.cards}>
          {data.streets.map(item => <button type="button" key={item.name} aria-pressed={street === item.name}
            onClick={() => setStreet(current => current === item.name ? null : item.name)} className={styles.card}>
            <span className={styles.cardTitle}>{item.name}</span>
            <span className={styles.dualMonths}>
              {[{'label': '当月', 'month': item.month, 'data': item.current, 'primary': true},
                {'label': '上月', 'month': item.previous_month, 'data': item.previous, 'primary': false}].map(side => <span
                key={side.label} className={`${styles.monthCol} ${side.primary ? styles.monthColPrimary : ''}`}>
                <span className={styles.monthLabel}>{side.label}{side.month ? ` ${side.month}` : ''}</span>
                <strong>{side.data.avg_price === null
                  ? <span className={styles.noPrice}>{side.primary ? '暂无成交价' : '—'}</span>
                  : <>{number.format(side.data.avg_price)} <small>元/㎡</small></>}</strong>
                <span>{side.data.community_count} 个小区</span>
                <span>{side.data.deal_count === null ? '套数 —' : `签约 ${side.data.deal_count} 套`}</span>
              </span>)}
            </span>
            {item.mom_percent != null && item.current.avg_price !== null && (
              <MomTag value={item.mom_percent} lowSample={item.current.community_count < 3} />
            )}
          </button>)}
        </div>}
    </section>
    <details className={styles.notes}>
      <summary>口径说明</summary>
      <p className={styles.note}>均价为当月有成交价小区的等权平均，非街道全量网签均价；签约套数为该街道小区当月观测之和。环比只对比两个月都有成交价的小区。</p>
      <p className={styles.note}>「近30日签约」为最近一次采集当日的网站截面值之和（非自然月成交），每小区取最新一次观测，非官方全量网签。</p>
    </details>
    <section aria-label="区域月度均价走势" className={styles.monthly}>
      <h2>区域月度均价走势</h2>
      {(data.street_trends ?? []).length === 0 ? <p className={styles.empty}>暂无区域月度均价数据</p> : (
        <MultiStreetTrendChart trends={data.street_trends ?? []} />
      )}
    </section>
    <section aria-label="二手房小区列表" className={styles.list}>
      <div className={styles.toolbar}>
        <h2>小区 <span>{rows.length}</span></h2>
        <label><span className={styles.visuallyHidden}>搜索小区</span><input type="search" placeholder="搜索小区（与顶部搜索同步）" value={query} onChange={event => { setQuery(event.target.value); onGlobalQueryChange?.(event.target.value); }} /></label>
        {hasFilter && <button type="button" onClick={() => { setStreet(null); setQuery(''); setQuick('all'); onGlobalQueryChange?.(''); }}>清空筛选</button>}
      </div>
      <div className={styles.quickFilters} role="group" aria-label="快捷筛选">
        {QUICK_FILTERS.map(option => <button key={option.key} type="button" aria-pressed={quick === option.key}
          className={quick === option.key ? styles.quickActive : undefined}
          onClick={() => setQuick(option.key)}>{option.label}</button>)}
        {/* F16: 价格档收进下拉, 选中档时按钮区不再有 3 个价格按钮 */}
        <select
          className={styles.priceBandSelect}
          aria-label="价格区间"
          value={PRICE_BANDS.some(band => band.value === quick) ? quick : 'all'}
          onChange={event => setQuick(event.target.value as QuickFilter)}
        >
          {PRICE_BANDS.map(band => <option key={band.value} value={band.value}>{band.label}</option>)}
        </select>
      </div>
      <div className={styles.tableWrap}>
        <table>
          <thead><tr><th scope="col">小区</th><th scope="col">街道</th><th scope="col">均价走势</th>{columns.map(column => <th key={column.key} scope="col"
            aria-sort={sort.key === column.key ? (sort.direction === 'asc' ? 'ascending' : 'descending') : undefined}>
            <button type="button" onClick={() => selectSort(column.key)}>{column.name}{sort.key === column.key && <span aria-hidden="true"> {sort.direction === 'asc' ? '↑' : '↓'}</span>}</button>
          </th>)}</tr></thead>
          <tbody>{rows.map(row => {
            const allMissing = row.deal_avg_price === null && row.deal_count === null
              && row.rent_to_sale_ratio === null;
            return <tr key={row.community_id} className={allMissing ? styles.rowAllMissing : undefined}>
            {/* data-label: 窄屏堆叠卡片模式用（与法拍/收录表同款），桌面端无感 */}
            <th scope="row" data-label="小区">{row.community_name}</th>
            <td data-label="街道">{district === 'all' && row.district + ' · '}{row.street ?? <span className={styles.streetPending} title="地址证据无法唯一确定街道归属">待确认</span>}</td>
            <td data-label="均价走势">{row.price_trend && row.price_trend.length >= 2
              ? <a className={styles.trendLink}
                href={buildDetailUrl(row.community_id, 'signed', { month: row.deal_month })}
                onClick={onOpenPriceDetail ? event => { event.preventDefault(); onOpenPriceDetail(row.community_id, row.deal_month); } : undefined}
                aria-label={`${row.community_name} 月度均价走势，查看价格详情`}
                title={`${row.community_name} 均价走势；点击查看月度签约均价详情`}>
                <Sparkline trend={row.price_trend} />
                <span className={styles.trendHint} aria-hidden="true">详情 ›</span>
              </a>
              : '—'}</td>
            <td className={styles.numCell} data-label="成交均价">{row.deal_avg_price === null ? '—' : <>{number.format(row.deal_avg_price)} 元/㎡<small>{row.deal_month}</small></>}</td>
            <td className={styles.numCell} data-label="环比">{row.mom_percent === null ? '—' : <MomTag value={row.mom_percent} prefix="" />}</td>
            <td className={styles.numCell} data-label="近 30 日签约套数" title={row.counts_captured_at ? `采集于 ${captureDate(row.counts_captured_at)}` : undefined}>{row.deal_count ?? '—'}</td>
            <td className={`${styles.numCell} ${row.rent_stale ? styles.staleRatio : undefined}`} data-label="月租售比" title="月租售比 1:N：整租挂牌单价中位数 ÷ 月租金中位数，N 越小租金相对售价越高">
              {row.rent_to_sale_ratio === null ? '—' : <>1:{number.format(row.rent_to_sale_ratio)}{row.rent_stale && <span className={styles.staleTag} title={`租金样本采集于 ${captureDate(row.rent_captured_at ?? '')}，已超过 30 天时效，仅供参考`}>旧</span>}
                <small className={styles.yieldLine} title="年租金回报率 = 12 ÷ 月租售比，按整租挂牌单价中位数估算，未扣物业费/空置/税费">年回报 {(12 / row.rent_to_sale_ratio * 100).toFixed(2)}%</small></>}
              {row.rent_sample_count !== null && <small>{row.rent_sample_count} 个整租样本{row.rent_captured_at && ` · ${captureDate(row.rent_captured_at)}`}</small>}</td>
            {allMissing && <td colSpan={5} className={styles.rowMissingHint} data-label="提示" aria-hidden="true">该小区暂无近期成交与租金记录</td>}
          </tr>;
          })}</tbody>
        </table>
        {rows.length === 0 && <p className={styles.empty}>{data.rows.length ? '没有符合条件的小区' : '暂无收录小区'}</p>}
      </div>
    </section>
    {scrolled && <button type="button" className={styles.backToTop} onClick={() => window.scrollTo({ top: 0, behavior: 'smooth' })}>回到顶部 ↑</button>}
  </main>;
}

export default function SecondHandOverview({ onOpenPriceDetail, globalQuery, onGlobalQueryChange }: {
  onOpenPriceDetail?: (communityId: string, month: string | null) => void;
  globalQuery?: string;
  onGlobalQueryChange?: (value: string) => void;
} = {}) {
  const [district, setDistrict] = useState<District>('滨江');
  const [result, setResult] = useState<{ district: District; data: Overview | null } | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      try {
        const response = await fetch(`/api/map/second-hand-overview?district=${encodeURIComponent(district)}`, { signal: controller.signal, cache: 'no-store' });
        if (!response.ok) throw new Error('overview request failed');
        const payload = await response.json();
        if (payload?.success !== true || !Array.isArray(payload.data?.streets) || !Array.isArray(payload.data?.rows)) throw new Error('invalid overview payload');
        if (!controller.signal.aborted) setResult({ district, data: payload.data });
      } catch {
        if (!controller.signal.aborted) setResult({ district, data: null });
      }
    }
    void load();
    return () => controller.abort();
  }, [attempt, district]);
  if (result?.district !== district || !result.data) return <main className={styles.overview}>
    <header className={styles.header}>
      <h1>二手房全览</h1>
      <DistrictSwitch district={district} onChange={setDistrict} />
    </header>
    {result?.district !== district
      ? <p className={styles.empty} role="status">正在加载二手房全览…</p>
      : <div className={styles.empty} role="status">二手房全览暂时无法加载。 <button type="button" onClick={() => { setResult(null); setAttempt(value => value + 1); }}>重试</button></div>}
  </main>;
  return <SecondHandOverviewView key={district} district={district} onDistrictChange={setDistrict}
    data={result.data} onOpenPriceDetail={onOpenPriceDetail} globalQuery={globalQuery} onGlobalQueryChange={onGlobalQueryChange} />;
}
