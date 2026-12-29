'use client';

import { useEffect, useState } from 'react';
import { AREA_OPTIONS, DISTRICTS, type DistrictFilter } from '../../lib/coverage';
import { fetchAuctionData, type AuctionListData } from '../../lib/auction-types';
import { amount, date, riskLabels, SafeLink, statuses } from '../community/CommunityAuctionHistory';
import AuctionPendingAssociations, { openAuctionCommunityReview } from './AuctionPendingAssociations';

// 法拍记录用表格逐条列示：一条拍卖轮次占一行，与数据看板、审核页的列表形态一致。
// 只有 done 且成交价为正才显示成交价与成交单价，其余显示「暂无」，不把缺值转成 0。
export function AuctionListContent({ data, onView, filtered = false }: { data: AuctionListData; onView: (id: string) => void; filtered?: boolean }) {
  // F2: 空态指引必须指向真实存在的控件（「维护采集」弹层内的「法拍」任务），不再引用不存在的「法拍刷新」
  if (!data.available) return <div className="auction-empty">尚未采集法拍数据。到「小区数据维护」页点「维护采集」，在弹层里启动「法拍」任务即可开始采集。</div>;
  return <>
    {/* F8: 未筛选时「累计」与「当前筛选」是同一个数, 只显示一个 */}
    <div className="auction-list-count"><strong>累计 {data.overall_total} 条拍卖记录</strong>{filtered && <span>当前筛选 {data.total} 条</span>}</div>
    <p className="auction-disclosure">列表按拍卖轮次展示，同一房产可能有多条记录；地图按小区汇总历史成交房源。来源：来拍辅助数据，未核验付款或过户，不代表区域全量。</p>
    <p className="auction-meta">采集更新 {date(data.last_run?.finished_at)} · {data.last_run?.complete ? '当次列表遍历完成' : '采集范围尚未完整遍历'}</p>
    {!data.records.length && <div className="auction-empty">{data.overall_total ? '当前筛选无结果' : '暂无法拍记录'}</div>}
    {!!data.records.length && <div className="auction-table-wrap">
      <table className="auction-table">
        <thead>
          <tr>
            <th>房源</th><th>状态</th><th>小区</th><th>面积</th><th>起拍价</th><th>成交价</th><th>成交单价</th><th>轮次与时间</th><th>详情与来源</th>
          </tr>
        </thead>
        <tbody>{data.records.map(record => {
          const deal = record.status === 'done' && record.deal_price_yuan != null && record.deal_price_yuan > 0;
          return <tr key={`${record.source}-${record.auction_id}`}>
                        {/* F-A5: 来源里地址与标题同文时不再重复显示一遍 */}
            <td data-label="房源"><strong>{record.title}</strong>{record.address && record.address !== record.title && <small>{record.address}</small>}</td>
            <td data-label="状态"><span className={`auction-status ${deal ? 'auction-status-done' : ''}`}>{statuses[record.status] ?? '状态未知'}</span></td>
            <td data-label="小区">
              <span className="auction-cell-community">{record.community_display_name || '未关联小区'}</span>
              {record.district && <small>{[record.district, record.coverage_street].filter(Boolean).join(' · ')}</small>}
              {record.community_id && <button className="btn btn-secondary" onClick={() => onView(record.community_id!)}>地图查看</button>}
            </td>
            <td data-label="面积" className="auction-cell-num">{record.area_m2 == null ? '面积未知' : `${record.area_m2}㎡`}</td>
            <td data-label="起拍价" className="auction-cell-num">{amount(record.start_price_yuan)}</td>
            <td data-label="成交价" className="auction-cell-num">{deal ? amount(record.deal_price_yuan) : '暂无'}</td>
            <td data-label="成交单价" className="auction-cell-num">{deal && record.deal_unit_price != null ? `${record.deal_unit_price.toLocaleString('zh-CN')} 元/㎡` : '暂无'}</td>
            <td data-label="轮次与时间">{record.round ? `${record.round}拍` : '轮次未知'}<small>结束 {date(record.end_at)}</small><small>开拍 {date(record.start_at)}</small></td>
            <td data-label="详情与来源" className="auction-cell-detail">
              <details><summary>查看房源事实与来源</summary><dl className="auction-facts">
              <div><dt>评估价</dt><dd>{amount(record.appraisal_price_yuan)}</dd></div>
                {/* F13: 来源只给到区级时别让人误以为是小区名 */}
                <div><dt>来源小区名</dt><dd>{record.community_name || '暂无'}{record.community_name && /区$|市$/.test(record.community_name) && <small className="auction-meta"> · 来源仅区域名，未解析出小区</small>}</dd></div>
                {Object.entries(riskLabels).map(([key, label]) => <div key={key}><dt>{label}</dt><dd>{record.risk_notes?.[key] || '未知'}</dd></div>)}
                {record.status === 'unknown' && <div><dt>来源状态</dt><dd>{record.source_status || '未知'}</dd></div>}
              </dl><p className="auction-meta">采集 {date(record.captured_at)} · 记录 {record.auction_id}</p><div className="auction-links"><SafeLink url={record.source_url}>来源记录</SafeLink><SafeLink url={record.original_url}>原始拍卖页面</SafeLink></div></details>
            </td>
          </tr>;
        })}</tbody>
      </table>
    </div>}
  </>;
}

export default function AuctionDataList({ refreshVersion, onView }: { refreshVersion: number; onView: (id: string) => void; onChanged: () => void }) {
  const [q, setQ] = useState('');
  const [district, setDistrict] = useState<DistrictFilter>('all');
  const [street, setStreet] = useState('');
  const [status, setStatus] = useState('');
  const [association, setAssociation] = useState('all');
  const [page, setPage] = useState(1);
  const [retry, setRetry] = useState(0);
  const [state, setState] = useState<{ key: string; data?: AuctionListData; error?: string } | null>(null);
  const key = JSON.stringify([q, district, street, status, association, page, refreshVersion, retry]);
  useEffect(() => {
    const controller = new AbortController();
    const params = new URLSearchParams({ q, district, street, association, page: String(page), page_size: '20' });
    if (status) params.set('status', status);
    const timer = setTimeout(() => {
      fetchAuctionData<AuctionListData>(`auctions?${params}`, controller.signal)
        .then(data => { if (!controller.signal.aborted) {
          if (page > 1 && !data.records.length) { setPage(Math.max(1, Math.ceil(data.total / 20))); return; }
          setState({ key, data });
        } })
        .catch(() => { if (!controller.signal.aborted) setState({ key, error: '法拍数据暂时不可用' }); });
    }, 200);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [q, district, street, status, association, page, refreshVersion, retry, key]);
  const current = state?.key === key ? state : null;
  return <section className="auction-data-page" aria-label="法拍数据">
    <header className="auction-list-heading"><div><p>滨江及萧山接壤街道 · 住宅</p><h2>法拍数据</h2></div><span>一条拍卖轮次一行，按小区看地图</span></header>
    <div className="auction-list-filters">
      <label>搜索房源<input maxLength={200} placeholder="标题、地址或小区名称" value={q} onChange={e => { setQ(e.target.value); setPage(1); }} /></label>
      <label>区域<select value={district} onChange={e => {
        setDistrict(e.target.value as DistrictFilter); setStreet(''); setPage(1);
      }}>{DISTRICTS.map(d => <option key={d} value={d}>{d === 'all' ? '全部区域' : d}</option>)}</select></label>
      {district === '萧山' && <label>街道<select value={street} onChange={e => { setStreet(e.target.value); setPage(1); }}>
        <option value="">全部接壤街道</option>
        {AREA_OPTIONS.萧山.map(name => <option key={name} value={name}>{name}</option>)}
      </select></label>}
      {/* F7: 状态按进行中/已结束分组, 一眼区分进行中的拍卖与历史结果 */}
      <label>拍卖状态<select value={status} onChange={e => { setStatus(e.target.value); setPage(1); }}><option value="">全部状态</option><optgroup label="进行中">{['todo', 'doing', 'pause', 'break'].map(value => <option key={value} value={value}>{statuses[value]}</option>)}</optgroup><optgroup label="已结束">{['done', 'failure', 'revocation', 'debt'].map(value => <option key={value} value={value}>{statuses[value]}</option>)}</optgroup><option value="unknown">状态未知</option></select></label>
      <label>小区关联<select value={association} onChange={e => { setAssociation(e.target.value); setPage(1); }}><option value="all">全部记录</option><option value="matched">已关联小区</option><option value="unmatched">未关联小区</option></select></label>
      <button className="btn btn-secondary" onClick={() => { setQ(''); setDistrict('all'); setStreet(''); setStatus(''); setAssociation('all'); setPage(1); }}>清空筛选</button>
      <button className="btn btn-secondary" onClick={openAuctionCommunityReview}>前往待审核小区</button>
    </div>
    {association === 'unmatched' && <AuctionPendingAssociations />}
    {!current && <p className="auction-empty" role="status">正在加载法拍记录…</p>}
    {current?.error && <div className="auction-empty" role="alert">{current.error} <button onClick={() => setRetry(v => v + 1)}>重试</button></div>}
    {current?.data && <><AuctionListContent data={current.data} onView={onView} filtered={district !== 'all' || !!q || !!status || association !== 'all'} />{current.data.total > 20 && <nav className="auction-pagination" aria-label="法拍记录分页"><button disabled={page === 1} onClick={() => setPage(v => v - 1)}>上一页</button><span>{page} / {Math.ceil(current.data.total / 20)}</span><button disabled={page * 20 >= current.data.total} onClick={() => setPage(v => v + 1)}>下一页</button></nav>}</>}
  </section>;
}
