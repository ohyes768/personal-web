'use client';

import { useCallback, useEffect, useState } from 'react';
import DirectoryDialog from '../community/DirectoryDialog';
import SubTabs from '../community/SubTabs';
import { rentalDataChanged } from '../../lib/rental-sources';
import { XingfuliProbe } from './XingfuliProbe';

type Candidate = { id: string; name: string; address?: string; district?: string; similarity?: number; manual_selectable?: boolean; manual_scope?: string };
export type RentalReview = { community_id: string; community_name: string; reason: string;
  district?: string; coverage_street?: string | null;
  message?: string; address?: string; candidates: Candidate[];
  candidate_count?: number; selectable_count?: number; selection_reason?: string };
function locationText(entry: RentalReview) {
  return [entry.district, entry.coverage_street, entry.address].filter(Boolean).join(' · ');
}

const reasons: Record<string, string> = { needs_selection: '请选择对应小区', missing: '暂无租金来源', no_listings: '暂无在租房源',
  search_failed: '来源查找失败', search_deferred: '未查完或未查询，可继续匹配', skipped: '已跳过' };
const filterLabels: Record<string, string> = { needs_selection: '待选择', missing: '未找到', no_listings: '暂无在租',
  search_failed: '查找失败', search_deferred: '未完成', skipped: '已跳过' };
const filterOrder = ['needs_selection', 'missing', 'no_listings', 'search_failed', 'search_deferred', 'skipped'];

/** 弹层 footer 的动作按钮：skipped 状态给「重新处理」，其余给「暂时跳过」。 */
export function RentalCandidateActions({ item, busy, onDecide }: {
  item: RentalReview; busy: boolean;
  onDecide: (action: 'bind' | 'skip' | 'reopen') => void;
}) {
  return <div className="directory-tabs-row-actions">
    {item.reason === 'skipped' ? <button className="btn btn-secondary" disabled={busy} onClick={() => onDecide('reopen')}>重新处理</button>
      : <button className="btn btn-secondary" disabled={busy} onClick={() => onDecide('skip')}>暂时跳过</button>}
  </div>;
}

export function RentalCandidateChoice({ item }: {
  item: RentalReview;
}) {
  return <div className="directory-candidate">
    <h4>{item.community_name} · {reasons[item.reason] || '待处理'}</h4>
    {locationText(item) && <p>{locationText(item)}</p>}
    {item.message && <p className="directory-warning">{item.message}</p>}
    <p className="directory-muted">在下方核对幸福里主页的名称、地址和范围；拿不准可以跳过。</p>
  </div>;
}

export function RentalSelectionTable({ items, onReview }: {
  items: RentalReview[]; onReview: (id: string) => void;
}) {
  return <div className="directory-table-wrap"><table className="review-table rental-selection-table">
    <thead><tr><th>小区</th><th>候选情况</th><th>待确认原因</th><th>操作</th></tr></thead>
    <tbody>{items.map(entry => {
      const total = entry.candidate_count ?? entry.candidates.length;
      const names = entry.candidates.slice(0, 2).map(c => c.name).join('、');
      return <tr key={entry.community_id}>
        <td data-label="小区"><strong>{entry.community_name}</strong><small>{locationText(entry) || '地址待补充'}</small></td>
        <td data-label="候选情况">{total ? `${total} 个候选` : '候选资料待刷新'}
          {entry.selectable_count !== undefined && total > 0 && <small>{entry.selectable_count} 个可人工选择</small>}
          {names && <small>{names}{total > 2 ? `等，共 ${total} 个` : ''}</small>}</td>
        <td data-label="待确认原因">{entry.selection_reason || '请打开弹框核对候选资料'}</td>
        <td data-label="操作"><button type="button" className="btn btn-secondary" onClick={() => onReview(entry.community_id)}>核对候选</button></td>
      </tr>;
    })}</tbody>
  </table></div>;
}

// F11: 「全部」是第一个页签; 空状态不再占页签位, 只展示有数据的分类
const ALL_FILTER = 'all';

export default function RentalAssociationReview({ onChanged }: { onChanged?: () => void }) {
  const [items, setItems] = useState<RentalReview[]>([]);
  const [associatedCount, setAssociatedCount] = useState(0);
  const [district, setDistrict] = useState('');
  const [reasonFilter, setReasonFilter] = useState(ALL_FILTER);
  const [selectedCommunity, setSelectedCommunity] = useState('');
  const [candidate, setCandidate] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const load = useCallback(async (signal?: AbortSignal) => {
    try {
      const response = await fetch('/api/map/rentals/association-tasks', { signal });
      const payload = await response.json();
      if (!response.ok || !payload.success) throw new Error(payload.detail || '租金待处理清单暂不可用');
      if (!signal?.aborted) { setItems(payload.data.items); setAssociatedCount(payload.data.associated_count ?? 0); setError(''); }
    } catch (e) { if (!signal?.aborted) setError(e instanceof Error ? e.message : '清单加载失败'); }
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    void Promise.resolve().then(() => { if (!controller.signal.aborted) return load(controller.signal); });
    const changed = () => { void load(controller.signal); };
    window.addEventListener('housing-rental-data-changed', changed);
    return () => { controller.abort(); window.removeEventListener('housing-rental-data-changed', changed); };
  }, [load]);
  const counts: Record<string, number> = {};
  const scoped = district ? items.filter(i => i.district?.replace(/区$/, '') === district) : items;
  for (const entry of scoped) counts[entry.reason] = (counts[entry.reason] || 0) + 1;
  const visible = reasonFilter === ALL_FILTER ? scoped : scoped.filter(i => i.reason === reasonFilter);
  const item = visible.find(i => i.community_id === selectedCommunity);
  function pickFilter(reason: string) { setReasonFilter(reason); setSelectedCommunity(''); setCandidate(''); }
  // F5: 与收录审核同一套 SubTabs (tablist 语义), 不再各写一份 role=group
  const filterTabs: [string, string, number | undefined][] = [
    [ALL_FILTER, '全部', scoped.length],
    ...filterOrder.filter(reason => (counts[reason] || 0) > 0)
      .map(reason => [reason, filterLabels[reason], counts[reason]] as [string, string, number | undefined]),
  ];
  async function decide(action: 'bind' | 'skip' | 'reopen') {
    if (!item) return;
    setBusy(true); setError('');
    try {
      const response = await fetch(`/api/map/rentals/association-tasks/${encodeURIComponent(item.community_id)}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, ...(action === 'bind' ? { candidate_id: candidate } : {}) }),
      });
      const payload = await response.json();
      if (!response.ok || !payload.success) throw new Error(payload.detail || '保存失败，请重试');
      setSelectedCommunity('');
      setCandidate('');
      await load(); rentalDataChanged(); onChanged?.();
    } catch (e) { setError(e instanceof Error ? e.message : '操作失败'); }
    finally { setBusy(false); }
  }
  return <section aria-label="租金来源待处理" className="directory-collection">
    <div className="directory-tabs-row">
      {/* F11: 只渲染有数据的分类页签 + 全部, 不再让 6 个「（0）」同屏; F5: 标准 tablist 语义 */}
      <SubTabs tabs={filterTabs} active={reasonFilter} onChange={pickFilter} label="租金分类" />
      <div className="directory-tabs-row-actions">
        <label className="directory-filter-field"><span>区域</span>
          <select className="select-input" value={district} onChange={e => { setDistrict(e.target.value); pickFilter(ALL_FILTER); }}>
            <option value="">全部区域</option><option value="滨江">滨江</option><option value="萧山">萧山接壤街道</option>
          </select>
        </label>
        <button type="button" className="btn btn-secondary directory-refresh" aria-label="刷新清单" title="刷新清单" onClick={() => void load()}>↻</button>
      </div>
    </div>
    {/* F4: 「已采集」是清单统计不是操作, 放页签行脚注, 不与刷新按钮挤在同一行动作区 */}
    <p className="directory-muted" style={{ margin: '6px 0 0', fontSize: '12px' }} title="已关联幸福里租金来源的小区数（含等待下一轮采集）">全部区域已关联（{associatedCount}）</p>
    {error && !item && <p role="alert" className="directory-warning">{error}</p>}
    {visible.length ? <div className="directory-workspace"><div className="directory-list-panel">
      {reasonFilter === 'needs_selection' ? <RentalSelectionTable items={visible} onReview={id => { setSelectedCommunity(id); setCandidate(''); }} />
        : <div className="rental-source-list">{visible.map(entry => {
        const top = Math.max(0, ...entry.candidates.map(c => c.similarity ?? 0));
        return <button key={entry.community_id} type="button"
          aria-pressed={selectedCommunity === entry.community_id}
          onClick={() => { setSelectedCommunity(entry.community_id === selectedCommunity ? '' : entry.community_id); setCandidate(''); }}>
          <span>{entry.community_name}</span>{entry.district && <small>{[entry.district, entry.coverage_street].filter(Boolean).join(' · ')}</small>}<small>{filterLabels[entry.reason] || entry.reason}{top > 0 ? ` · ${Math.round(top * 100)}%` : ''}</small></button>;
      })}</div>}
    </div>
      {item && <DirectoryDialog title={item.community_name} onClose={() => { setSelectedCommunity(''); setCandidate(''); }}
        footer={<RentalCandidateActions item={item} busy={busy} onDecide={action => void decide(action)} />}>
        {error && <p role="alert" className="directory-warning">{error}</p>}
        <RentalCandidateChoice item={item} />
        <XingfuliProbe communityId={item.community_id} onChanged={() => { void load(); onChanged?.(); }} />
      </DirectoryDialog>}</div>
      : <p className="directory-empty">{filterLabels[reasonFilter] || '该类别'}下暂无小区。</p>}
  </section>;
}
