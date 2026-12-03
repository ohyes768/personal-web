'use client';

import { useEffect, useState } from 'react';
import { compareNumericMissingLast } from '../../lib/rental-dashboard';
import styles from './SecondHandOverview.module.css';

type Row = {
  community_id: string; community_name: string; street: string | null;
  deal_avg_price: number | null; deal_month: string | null; mom_percent: number | null;
  deal_count: number | null; counts_captured_at: string | null;
  rent_to_sale_ratio: number | null; rent_sample_count: number | null; rent_captured_at: string | null;
  price_trend?: { month: string; avg_price: number }[];
};
type Overview = {
  month: string | null;
  streets: { name: string; avg_price: number | null; community_count: number; mom_percent?: number | null }[];
  rows: Row[];
  latest_signings?: { month: string; total: number; mom_percent: number | null; captured_date: string | null } | null;
  region_trend?: { month: string; avg_price: number; community_count: number }[];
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

// 区域走势图: 同月收录小区等权平均; 每月参与小区数不同, 只作趋势参考。
function RegionTrendChart({ trend }: { trend: { month: string; avg_price: number; community_count: number }[] }) {
  const width = 720;
  const height = 160;
  const points = trend.filter(point => point.avg_price > 0);
  const path = trendPath(points.map(point => point.avg_price), width, height);
  if (!path) return <p className={styles.empty}>暂无区域月度均价数据</p>;
  const min = Math.min(...points.map(point => point.avg_price));
  const max = Math.max(...points.map(point => point.avg_price));
  return <div className={styles.regionChart}>
    <svg width="100%" height={height} viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none" role="img"
      aria-label={`区域月度均价走势，共 ${points.length} 个月`}>
      <path d={path} fill="none" stroke="#17664e" strokeWidth="2" />
      <circle cx={width} cy={height - ((points[points.length - 1].avg_price - min) / ((max - min) || 1)) * height} r="3.5" fill="#17664e" />
    </svg>
    <div className={styles.regionAxis}>
      <span>{points[0].month}</span>
      <span>{min.toLocaleString('zh-CN')} ~ {max.toLocaleString('zh-CN')} 元/㎡</span>
      <span>{points[points.length - 1].month} · {number.format(points[points.length - 1].avg_price)} 元/㎡ · {points[points.length - 1].community_count} 个小区</span>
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
          <span>{item.name}</span>
          <strong>{item.avg_price === null ? '—' : <>{number.format(item.avg_price)} <small>元/㎡</small></>}</strong>
          <span>{item.community_count} 个小区参与统计</span>
          {item.mom_percent != null && item.avg_price !== null && (
            <span className={styles.mom}>环比 {percent.format(item.mom_percent)}%</span>
          )}
        </button>)}
      </div>
      <p className={styles.note}>同月收录小区成交均价的等权平均，非街道全量网签均价。环比只对比两个月都有成交价的小区。</p>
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
      {(data.region_trend ?? []).length === 0 ? <p className={styles.empty}>暂无区域月度均价数据</p> : (
        <RegionTrendChart trend={data.region_trend ?? []} />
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
            <td>{row.rent_to_sale_ratio === null ? '—' : `1:${number.format(row.rent_to_sale_ratio)}`}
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
