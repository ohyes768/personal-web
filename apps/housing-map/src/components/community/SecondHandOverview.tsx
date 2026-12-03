'use client';

import { useEffect, useState } from 'react';
import { compareNumericMissingLast } from '../../lib/rental-dashboard';
import styles from './SecondHandOverview.module.css';

type Row = {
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
const percent = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2, signDisplay: 'exceptZero' });
const shanghaiDate = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' });

function captureDate(value: string) {
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? shanghaiDate.format(timestamp) : '—';
}

// 折线共用几何: 点均分宽度、价格归一化高度, 缺口(无价格月份)由调用方预先剔除。
export function trendPath(values: number[], width: number, height: number): string {
  if (values.length < 2) return '';
  const min = Math.min(...values);
  const max = Math.max(...values);
  const span = max - min || 1;
  return values.map((value, index) => {
    const x = (index / (values.length - 1)) * width;
    const y = height - ((value - min) / span) * height;
    return `${index === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`;
  }).join(' ');
}

function Sparkline({ trend }: { trend: { month: string; avg_price: number }[] }) {
  const width = 120;
  const height = 28;
  const path = trendPath(trend.map(point => point.avg_price), width, height);
  if (!path) return <span className={styles.trendEmpty}>—</span>;
  const last = trend[trend.length - 1];
  return <svg className={styles.sparkline} width={width} height={height} viewBox={`0 0 ${width} ${height}`}
    role="img" aria-label={`${trend.length} 个月均价走势，最近 ${last.month} ${number.format(last.avg_price)} 元/㎡`}>
    <path d={path} fill="none" stroke="currentColor" strokeWidth="1.5" />
  </svg>;
}

// 区域走势图: 每条线一个街道, 同月收录小区等权平均; 参与小区数逐月不同, 只作趋势参考。
const STREET_COLORS: Record<string, string> = {
  西兴: '#17664e', 长河: '#3B76D2', 浦沿: '#D94F7E', 滨盛: '#DE8F0E',
};

function MultiStreetTrendChart({ trends }: { trends: { name: string; points: { month: string; avg_price: number; community_count: number }[] }[] }) {
  const width = 720;
  const height = 160;
  const active = trends.filter(t => t.points.length >= 2);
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
  return <div className={styles.regionChart}>
    <svg width="100%" height={height} viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none" role="img"
      aria-label={`区域月度均价走势，共 ${months.length} 个月，${active.length} 个街道`}>
      {active.map(t => {
        if (t.points.length < 2) return null;
        const coords = t.points.map(p => `${toX(p.month).toFixed(1)},${toY(p.avg_price).toFixed(1)}`);
        return <path key={t.name} d={`M${coords.join(' L')}`} fill="none"
          stroke={STREET_COLORS[t.name] ?? '#17664e'} strokeWidth="2" />;
      })}
    </svg>
    <div className={styles.legend}>
      {active.map(t => {
        const last = t.points[t.points.length - 1];
        return <span key={t.name} className={styles.legendItem}>
          <i style={{ background: STREET_COLORS[t.name] ?? '#17664e' }} />
          {t.name} {number.format(last.avg_price)} 元/㎡ · {last.month} · {last.community_count} 个小区
        </span>;
      })}
    </div>
    <div className={styles.regionAxis}>
      <span>{months[0]}</span>
      <span>{min.toLocaleString('zh-CN')} ~ {max.toLocaleString('zh-CN')} 元/㎡</span>
      <span>{months[months.length - 1]}</span>
    </div>
    <p className={styles.note}>各月为当月有成交价小区的等权平均，参与小区数逐月不同，仅作趋势参考。</p>
  </div>;
}

export function filterOverviewRows(rows: Row[], query: string, street: string | null, key: SortKey, direction: Direction) {
  const term = query.trim().toLocaleLowerCase('zh-CN');
  return rows.filter(row => (!street || row.street === street) && row.community_name.toLocaleLowerCase('zh-CN').includes(term))
    .sort((a, b) => compareNumericMissingLast(a[key], b[key], direction) || a.community_name.localeCompare(b.community_name, 'zh-CN'));
}

export function SecondHandOverviewView({ data }: { data: Overview }) {
  const [street, setStreet] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [sort, setSort] = useState<{ key: SortKey; direction: Direction }>({ key: 'deal_avg_price', direction: 'desc' });
  const rows = filterOverviewRows(data.rows, query, street, sort.key, sort.direction);
  const selectSort = (key: SortKey) => setSort(previous => ({ key, direction: previous.key === key && previous.direction === 'desc' ? 'asc' : 'desc' }));
  return <main className={styles.overview}>
    <header className={styles.header}>
      <h1>滨江二手房全览</h1>
      <span>数据来源：透明售房网 · 区域统计月份：{data.month ?? '—'}</span>
    </header>
    <section aria-label="三街道成交概览">
      <div className={styles.cards}>
        {data.streets.map(item => <button type="button" key={item.name} aria-pressed={street === item.name}
          onClick={() => setStreet(current => current === item.name ? null : item.name)} className={styles.card}>
          <span className={styles.cardTitle}>{item.name}</span>
          <span className={styles.dualMonths}>
            {[{'label': '当月', 'month': item.month, 'data': item.current},
              {'label': '上月', 'month': item.previous_month, 'data': item.previous}].map(side => <span
              key={side.label} className={styles.monthCol}>
              <span className={styles.monthLabel}>{side.label}{side.month ? ` ${side.month}` : ''}</span>
              <strong>{side.data.avg_price === null ? '—' : <>{number.format(side.data.avg_price)} <small>元/㎡</small></>}</strong>
              <span>{side.data.community_count} 个小区</span>
              <span>{side.data.deal_count === null ? '套数 —' : `签约 ${side.data.deal_count} 套`}</span>
            </span>)}
          </span>
          {item.mom_percent != null && item.current.avg_price !== null && (
            <span className={styles.mom}>环比 {percent.format(item.mom_percent)}%</span>
          )}
        </button>)}
      </div>
      <p className={styles.note}>均价为当月有成交价小区的等权平均，非街道全量网签均价；签约套数为该街道小区当月观测之和。环比只对比两个月都有成交价的小区。</p>
    </section>
    <section aria-label="区域近30日签约" className={styles.monthly}>
      <h2>区域近30日签约</h2>
      {!data.latest_signings ? <p className={styles.empty}>暂无签约采集数据</p> : (
        <>
          <div className={styles.cards}>
            <div className={styles.card}>
              <strong>{number.format(data.latest_signings.total)} <small>套</small></strong>
              <span>{data.latest_signings.captured_date ? `采集于 ${data.latest_signings.captured_date}` : data.latest_signings.month}</span>
              {data.latest_signings.mom_percent != null && (
                <span className={styles.mom}>环比 {percent.format(data.latest_signings.mom_percent)}%</span>
              )}
            </div>
          </div>
          <p className={styles.note}>已收录小区「近 30 日签约」套数之和，为最近一次采集当日的网站截面值（非自然月成交），每小区取最新一次观测，非官方全量网签。</p>
        </>
      )}
    </section>
    <section aria-label="区域月度均价走势" className={styles.monthly}>
      <h2>区域月度均价走势</h2>
      {(data.street_trends ?? []).length === 0 ? <p className={styles.empty}>暂无区域月度均价数据</p> : (
        <MultiStreetTrendChart trends={data.street_trends ?? []} />
      )}
    </section>
    <section aria-label="二手房小区列表" className={styles.list}>
      <div className={styles.toolbar}>
        <h2>小区 <span>{rows.length}</span></h2>
        <label><span className={styles.visuallyHidden}>搜索小区</span><input type="search" placeholder="搜索小区" value={query} onChange={event => setQuery(event.target.value)} /></label>
        {street && <button type="button" onClick={() => setStreet(null)}>查看全部街道</button>}
      </div>
      <div className={styles.tableWrap}>
        <table>
          <thead><tr><th scope="col">小区</th><th scope="col">街道</th><th scope="col">均价走势</th>{columns.map(column => <th key={column.key} scope="col"
            aria-sort={sort.key === column.key ? (sort.direction === 'asc' ? 'ascending' : 'descending') : undefined}>
            <button type="button" onClick={() => selectSort(column.key)}>{column.name}{sort.key === column.key && <span aria-hidden="true"> {sort.direction === 'asc' ? '↑' : '↓'}</span>}</button>
          </th>)}</tr></thead>
          <tbody>{rows.map(row => <tr key={row.community_id}>
            <th scope="row">{row.community_name}</th><td>{row.street ?? '待确认'}</td>
            <td>{row.price_trend && row.price_trend.length >= 2 ? <Sparkline trend={row.price_trend} /> : '—'}</td>
            <td>{row.deal_avg_price === null ? '—' : <>{number.format(row.deal_avg_price)} 元/㎡<small>{row.deal_month}</small></>}</td>
            <td>{row.mom_percent === null ? '—' : `${percent.format(row.mom_percent)}%`}</td>
            <td>{row.deal_count ?? '—'}{row.deal_count !== null && row.counts_captured_at && <small>采集于 {captureDate(row.counts_captured_at)}</small>}</td>
            <td className={row.rent_stale ? styles.staleRatio : undefined}>
              {row.rent_to_sale_ratio === null ? '—' : <>1:{number.format(row.rent_to_sale_ratio)}{row.rent_stale && <span className={styles.staleTag} title={`租金样本采集于 ${captureDate(row.rent_captured_at ?? '')}，已超过 30 天时效，仅供参考`}>旧</span>}</>}
              {row.rent_sample_count !== null && <small>{row.rent_sample_count} 个整租样本{row.rent_captured_at && ` · ${captureDate(row.rent_captured_at)}`}</small>}</td>
          </tr>)}</tbody>
        </table>
        {rows.length === 0 && <p className={styles.empty}>{data.rows.length ? '没有符合条件的小区' : '暂无收录小区'}</p>}
      </div>
    </section>
  </main>;
}

export default function SecondHandOverview() {
  const [result, setResult] = useState<{ data: Overview | null } | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      try {
        const response = await fetch('/api/map/second-hand-overview', { signal: controller.signal, cache: 'no-store' });
        if (!response.ok) throw new Error('overview request failed');
        const payload = await response.json();
        if (payload?.success !== true || !Array.isArray(payload.data?.streets) || !Array.isArray(payload.data?.rows)) throw new Error('invalid overview payload');
        if (!controller.signal.aborted) setResult({ data: payload.data });
      } catch {
        if (!controller.signal.aborted) setResult({ data: null });
      }
    }
    void load();
    return () => controller.abort();
  }, [attempt]);
  if (!result) return <p className={styles.empty} role="status">正在加载二手房全览…</p>;
  if (!result.data) return <div className={styles.empty} role="status">二手房全览暂时无法加载。 <button type="button" onClick={() => { setResult(null); setAttempt(value => value + 1); }}>重试</button></div>;
  return <SecondHandOverviewView data={result.data} />;
}
