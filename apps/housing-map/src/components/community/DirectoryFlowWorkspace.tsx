'use client';

import { useEffect, useRef, useState } from 'react';
import { Community, Source, DirectorySourceCard, marketLabels, mapLabels, safeDirectoryLink } from './DirectoryCards';
import SubTabs from './SubTabs';
import PositionPanel, { Position, PositionBadge, positionLabels, positionQueryLabel } from './PositionPanel';
import UseReviewPanel, { UseReview, UseReviewBadge, formatUseReviewMessage } from './UseReviewPanel';
import RentalAssociationReview from '../rental/RentalAssociationReview';
import DirectoryDialog from './DirectoryDialog';
import MergeDialog from './MergeDialog';
import { CatalogTmsfDetails } from './CatalogTmsfDetails';
import { CatalogReviewAction, type CatalogReviewKind } from './CatalogReviewAction';
import CatalogFilters, { CatalogFilterValues, catalogFilterParams, catalogFiltersForMode, emptyCatalogFilters } from './CatalogFilters';
import { rentalRefreshDiagnostics } from '../../lib/rental-dashboard';
import { taskBadge, formatMetrics, relativeTime, absoluteTime, type BadgeTone, type Metric } from '../../lib/collection-tasks';
import type { RentalRequestDiagnostics } from '../../lib/rental-types';
import { AuctionCoverage, RentalCoverage, CatalogAuctionRecords, CatalogRentalDetails, type CatalogCoverage, type CatalogAuctionRecord } from './CatalogCoverage';

export type CatalogRow = Community & { property_types?: string[]; position?: Position; use_review?: UseReview;
  merged_to?: string | null;
  collection_pipeline_version?: string; workflow_state?: 'pending' | 'admitted' | 'excluded';
  qualification: string; facts_state: string; exclusion_reason: string;
  source_record_id?: string; geographic_address?: string; coordinate_evidence?: { source_id?: string; captured_at?: string };
  coverage?: CatalogCoverage; auction_records?: CatalogAuctionRecord[] };
type Auction = Source & { revision: string; skipped: boolean; candidates: Community[]; reason: string;
  auction_ids?: string[]; rounds?: { auction_id: string; title?: string; source_url?: string; round?: number }[] };
type Summary = { active: boolean; admitted: number; excluded: number; auction_pending: number; pipeline?: boolean; pending?: number };

export function catalogScope(mode: string, pipeline = false) {
  return { state: mode === 'pending' ? 'excluded' : mode,
    workflow: pipeline && (mode === 'pending' || mode === 'excluded') ? mode : '' };
}

export function CatalogTabs({ summary, mode, onChange }: { summary: Summary | null; mode: string; onChange: (mode: string) => void }) {
  const tabs = [['admitted', '已收录', summary?.admitted],
    ...(summary?.pipeline ? [['pending', '待处理', summary.pending]] : []),
    ['excluded', '不收录', summary?.pipeline ? Math.max(0, summary.excluded - (summary.pending || 0)) : summary?.excluded]] as [string, string, number | undefined][];
  return <SubTabs tabs={tabs} active={mode} onChange={onChange} label="收录审核状态" />;
}

/** 小区数据维护下的两个页签，与收录审核的页签同一套样式与交互。 */
export function MaintenanceTabs({ summary, mode, onChange }: { summary: Summary | null; mode: string; onChange: (mode: string) => void }) {
  const tabs: [string, string, number | undefined][] = [
    ['rental', '租金来源', undefined],
    ['auctions', '法拍待关联', summary?.auction_pending],
  ];
  return <SubTabs tabs={tabs} active={mode} onChange={onChange} label="维护事项" />;
}

type Page<T> = { items: T[]; total: number; page: number; property_types?: string[] };
type Job = RentalRequestDiagnostics & { running: boolean; phase: string; finished_at?: string; started_at?: string; processed?: number; total?: number; success?: number;
  matched?: number; new?: number; existing?: number; updated?: number; skipped?: number; review?: number; not_found?: number;
  failed?: number; incomplete?: number; conflict?: number; uncertain?: number; requests?: number; skipped_by_state?: Record<string, number>; error?: string | number;
  retryable?: number; unqueried?: number; continuable?: number | null; mode?: 'continue' | 'all' | 'refresh_all' | 'unqueried' | 'retry_failed' | 'full' | 'incremental';
  incremental_count?: number; current_community_id?: string; current_community_name?: string; current_step?: string;
  diagnostics?: { requests?: number; cache_hits?: number; wait_seconds?: number; http_seconds?: number; elapsed_seconds?: number; early_stop?: boolean };
  resolutions?: Record<string, number>; evidence_issues?: { name?: string; message: string }[];
  position_followup?: { state: string; targets?: number; message?: string };
  stage?: string; association?: { checked?: number; matched?: number; pending?: number; missing?: number; failed?: number; deferred?: number; incomplete?: number }; errors?: { message: string; name?: string; state?: string; reason?: string }[]; truncated?: { message: string; state?: string; reason?: string }[] };
type IncomingJob = Omit<Job, 'errors'> & { total_communities?: number; processed_communities?: number; success_count?: number;
  errors?: Job['errors'] | { items?: { message: string }[]; total?: number } };
export function normalizeCollectionJob(value: IncomingJob | null): Job | null {
  if (!value) return null;
  return { ...value, total: value.total ?? value.total_communities, processed: value.processed ?? value.processed_communities,
    success: value.success ?? value.success_count,
    errors: Array.isArray(value.errors) ? value.errors : value.errors?.items || [] };
}
/** 采集任务按归属页签分流: 收录审核收名单与资料类, 小区数据维护收租金与法拍类。 */
export type TaskScope = 'admission' | 'maintenance';
type CollectionTask = { id: string; label: string; short: string; stop: string; path: string; hint: string;
  body?: object; group?: string; scope: TaskScope;
  /** 「?」悬浮时的一句摘要 */
  tip: string;
  /** 「?」展开后的差异规则（更新全部 vs 继续） */
  detail?: string };
const rentalGroupTitle = '租金流程';
const rentalGroupHint = '先匹配来源，再更新租金；两步互斥。';
const tasks: CollectionTask[] = [
  { id: 'tmsf', label: '住宅名称采集', short: '透明售房网', stop: '停止采集', path: '/directory/collection',
    hint: '重新扫描名单、更新用途与挂牌数量。',
    tip: '重新扫描名单并更新用途、挂牌数量，新房采集后自动衔接主体匹配。',
    detail: '新房采集基本资料后自动衔接主体匹配，可靠的高德主体地址可直接用于收录；继续采集只补查未完成的资料，跳过已完成、身份冲突、待地点匹配及来源资料缺失的项。',
    body: { sources: ['tmsf'] }, scope: 'admission' },
  { id: 'amap', label: '补全高德定位', short: '高德定位', stop: '停止补全定位', path: '/directory/workflow/positions',
    hint: '仅已收录住宅，批量补待补全与失败项。',
    tip: '仅已收录住宅；批量补待补全和失败项，保留人工结果。',
    detail: '更新全部会重查符合条件的楼盘，保留人工确认结果；继续匹配处理尚未查询、未完成和查询失败／不完整的项目，跳过已完成、未找到及待人工确认项。不设每轮请求总量上限，请求间隔 2 秒。',
    scope: 'admission' },
  { id: 'use', label: '核对住宅用途', short: '用途核对', stop: '停止用途核对', path: '/directory/workflow/use-reviews',
    hint: '核对用途缺失、冲突、公寓商住等需核实项目。',
    tip: '核对用途缺失、冲突、公寓商住等需核实项目，冲突由你确认。',
    detail: '已有人工决定、明确非住宅和区域异常项不重复查询；用途冲突留在名单里等你确认，不会自动取舍。',
    scope: 'admission' },
  { id: 'rentalMatch', label: '匹配租金来源', short: '来源匹配', stop: '停止匹配', path: '/rentals/source-matching',
    hint: '为缺来源的小区匹配幸福里。',
    tip: '为缺来源的已收录小区匹配幸福里，不会采集租金。',
    detail: '全量匹配会重新查询所有缺来源小区；继续匹配只查剩余、新增及失败项，跳过已查完的待选择和未找到项。已关联及人工跳过的小区会保留。',
    group: 'rental', scope: 'maintenance' },
  { id: 'rent', label: '更新租金数据', short: '租金更新', stop: '停止更新租金', path: '/rentals/refresh',
    hint: '重新采集已关联小区的租金并更新统计。',
    tip: '重新采集已关联小区的租金并更新统计。',
    detail: '不会改动来源关联；租金样本 30 天有效，过期后全览页租售比显示 —，重新采集即恢复。更新全部重采所有已关联小区；继续采集只补尚未采集、失败或未完成项，已查完但无房源的不重复采集。',
    group: 'rental', scope: 'maintenance' },
  { id: 'auction', label: '采集法拍', short: '法拍', stop: '停止采集法拍', path: '/auctions/refresh',
    hint: '采集滨江和萧山接壤街道的法拍住宅，按区匹配小区。',
    tip: '采集滨江和萧山接壤街道的法拍住宅，按区匹配小区。',
    scope: 'maintenance' },
];
/** 每个页签的采集入口叫法: 按钮短, 弹层标题说全。 */
const scopeLabels: Record<TaskScope, { button: string; dialog: string }> = {
  admission: { button: '收录采集', dialog: '收录采集任务' },
  maintenance: { button: '维护采集', dialog: '维护采集任务' },
};
/** 当前页签可见的任务: 新名单流程下用途核对并入收录列表, 不再单独成任务。 */
function visibleTasks(scope: TaskScope, pipeline: boolean): CollectionTask[] {
  return tasks.filter(t => t.scope === scope && (!pipeline || t.id !== 'use')).map(t =>
    pipeline && t.id === 'amap'
      ? { ...t, label: '匹配楼盘地点与类型',
        hint: '候选楼盘先确认主体地点，同时保存坐标与类型，再自动分类；多个主体由你选择。',
        tip: '候选楼盘先确认主体地点，同时保存坐标与类型，再自动分类。',
        detail: '更新全部会重查符合条件的楼盘，保留人工确认结果；继续匹配处理尚未查询、未完成和查询失败／不完整的项目，跳过已完成、未找到及待人工确认项。' }
      : pipeline && t.id === 'tmsf' ? { ...t, label: '采集楼盘名单与资料',
        tip: '扫描名单并采集楼盘基本资料，新房采集后自动衔接主体匹配。' } : t);
}
type TaskGroup = { id: string; title?: string; hint?: string; tasks: CollectionTask[] };
/** 同一 group 的相邻任务收进同一区块：租金两步（匹配来源 → 更新租金）本是一条流程，不该散在任务列表里。 */
function taskGroups(list: CollectionTask[]): TaskGroup[] {
  return list.reduce<TaskGroup[]>((groups, t) => {
    const last = groups[groups.length - 1];
    if (t.group && last && last.id === t.group) {
      groups[groups.length - 1] = { ...last, tasks: [...last.tasks, t] };
      return groups;
    }
    return [...groups, { id: t.group || t.id, title: t.group ? rentalGroupTitle : undefined,
      hint: t.group ? rentalGroupHint : undefined, tasks: [t] }];
  }, []);
}
const stageLabels: Record<string, string> = { matching: '匹配幸福里来源', checking: '检查租金来源', discovering: '查找租金来源', crawling: '采集租金房源',
  publishing: '发布租金统计', names: '更新小区名录', property_types: '补充用途资料' };
const phases: Record<string, string> = { running: '正在采集', crawling: '正在采集', publishing: '正在发布', checking_sources: '检查来源', idle: '尚未采集',
  succeeded: '采集完成', done: '采集完成', failed: '采集失败', error: '采集失败', partial_failed: '部分完成',
  cancelled: '已取消', interrupted: '服务重启，任务中断', cancelling: '正在取消', cooling_down: '来源冷却中，将自动继续', budget_exhausted: '本轮预算用完，可继续匹配' };

function taskPhase(t: (typeof tasks)[number], job: Job) {
  if (t.id === 'rentalMatch') {
    if (job.phase === 'done') return '匹配完成';
    if (job.phase === 'running') return '正在匹配';
    if (job.phase === 'idle') return '尚未匹配';
    if (job.phase === 'failed') return '匹配失败';
  }
  return phases[job.phase] || job.phase;
}

export async function workflowRequest<T>(path: string, method = 'GET', body?: object, signal?: AbortSignal): Promise<T> {
  const response = await fetch('/api/map' + path, { method, signal,
    headers: body ? { 'Content-Type': 'application/json' } : undefined, body: body ? JSON.stringify(body) : undefined });
  const packet = await response.json();
  if (!response.ok || packet.success === false) throw new Error(typeof packet.detail === 'string' ? packet.detail : packet.message || packet.error || '请求失败，请重试');
  return packet.data as T;
}

/** 进度：已处理 X / Y。只有算得出分母才带 "/ Y"。齿轮悬浮说明仍用这句。 */
function taskProgressText(job: Job | null): string | null {
  if (job?.processed === undefined) return null;
  if (!job.total && !job.processed) return null;
  return `已处理 ${job.processed}${job.total !== undefined ? ` / ${job.total}` : ''}`;
}

/** 徽标上的进度后缀。标题行不再重复「已处理 X / Y」。 */
function badgeProgress(job: Job | null): string {
  if (job?.processed === undefined) return '';
  if (!job.processed && !job.total) return '';
  return ` · ${job.processed}${job.total !== undefined ? `/${job.total}` : ''}`;
}

/** 数量已知且大于 0 才带括号；0 与未知都不显示括号。 */
function continueLabel(base: string, count: number | null | undefined, noun = ''): string {
  return typeof count === 'number' && count > 0 ? `${base}（${noun}${count}）` : base;
}

/** 本轮产出：跑完这次任务的结果与待办。零值不显示。 */
function taskOutputMetrics(t: CollectionTask, job: Job | null): Metric[] {
  if (!job) return [];
  switch (t.id) {
    case 'tmsf': return [
      { label: '新来源', value: job.new ?? 0 }, { label: '已有', value: job.existing ?? 0 },
      { label: '补全', value: job.updated ?? 0 }, { label: '跳过', value: job.skipped ?? 0 }];
    case 'amap': return [
      { label: '补全', value: job.updated ?? 0 }, { label: '待人工确认', value: job.review ?? 0 },
      { label: '未找到主体地点', value: job.not_found ?? 0 }, { label: '查询失败', value: job.failed ?? 0 },
      { label: '返回不完整', value: job.incomplete ?? 0 }];
    case 'use': return [
      { label: '已完成用途核对', value: job.updated ?? 0 }, { label: '用途冲突，待人工确认', value: job.conflict ?? 0 },
      { label: '未找到高德地点', value: job.not_found ?? 0 }, { label: '高德地点匹配不明确', value: job.uncertain ?? 0 },
      { label: '查询失败', value: typeof job.error === 'number' ? job.error : 0 }, { label: '跳过', value: job.skipped ?? 0 }];
    case 'rentalMatch':
    case 'rent': return [
      { label: '已关联', value: job.association?.matched ?? 0 }, { label: '待选择', value: job.association?.pending ?? 0 },
      { label: '未找到', value: job.association?.missing ?? 0 }];
    case 'auction': return [{ label: '本次法拍', value: job.matched ?? 0, unit: ' 条' }];
    default: return [];
  }
}

/** 总量与分项：本轮跑了多少、还有哪些没跑完。零值不显示。 */
function taskDetailMetrics(t: CollectionTask, job: Job | null): Metric[] {
  if (!job) return [];
  switch (t.id) {
    case 'tmsf': return job.resolutions ? [
      { label: '基本资料齐备', value: job.resolutions.ready ?? 0 }, { label: '非住宅', value: job.resolutions.non_residential ?? 0 },
      { label: '待地点匹配', value: job.resolutions.position_pending ?? 0 }, { label: '身份待核对', value: job.resolutions.identity_conflict ?? 0 },
      { label: '网络可重试', value: job.resolutions.retryable ?? 0 }, { label: '基本资料待取得', value: job.resolutions.facts_pending ?? 0 }] : [];
    case 'amap': return !job.skipped_by_state && job.skipped ? [{ label: '跳过', value: job.skipped }] : [];
    case 'rentalMatch':
    case 'rent': return job.association ? [
      { label: '已检查', value: job.association.checked ?? 0 }, { label: '查询失败', value: job.association.failed ?? 0 },
      { label: '未查完', value: job.association.incomplete ?? 0 }, { label: '未查询', value: job.association.deferred ?? 0 }] : [];
    default: return [];
  }
}

/** 齿轮悬浮说明用的一行摘要。 */
function taskCounts(t: (typeof tasks)[number], job: Job | null): string {
  return [job?.stage && stageLabels[job.stage], taskProgressText(job), formatMetrics(taskOutputMetrics(t, job))]
    .filter(Boolean).join(' · ');
}
function taskStateOf(t: (typeof tasks)[number], jobs: Record<string, Job | null>, errors: Record<string, string>): 'running' | 'failed' | 'info' {
  const job = jobs[t.id];
  return job?.running ? 'running' : (errors[t.id] || job?.error) ? 'failed' : 'info';
}

/** 徽标 = 归并后的状态词 + 进度。有报错时一律按失败显示，不被 phase 掩盖。租金匹配只把 idle 说成「尚未匹配」。 */
function taskBadgeState(t: CollectionTask, job: Job | null, error: string): { tone: BadgeTone; label: string } {
  if (error) return { tone: 'failed', label: '失败' };
  const badge = taskBadge(job?.phase, t.id === 'rentalMatch' ? { idleLabel: '尚未匹配' } : {});
  return { tone: badge.tone, label: `${badge.label}${badgeProgress(job)}` };
}

/** 采集任务弹层：触发/停止/完整进度都收在弹层里，页面上不再常驻状态条。 */
export function CollectionControls({ active, jobs, errors, busy, action, open = false, onOpenChange = () => {}, pipeline = false, scope = 'admission', expandedTasks = {}, onToggleTask = () => {} }: {
  pipeline?: boolean; scope?: TaskScope;
  expandedTasks?: Record<string, boolean>; onToggleTask?: (id: string) => void;
  active: boolean; jobs: Record<string, Job | null>; errors: Record<string, string>; busy: boolean;
  action: (path: string, method: string, body?: object) => void; open?: boolean; onOpenChange?: (open: boolean) => void }) {
  const availableTasks = visibleTasks(scope, pipeline);
  const renderTask = (t: CollectionTask) => {
    const job = jobs[t.id];
    const running = !!job?.running;
    const state = taskStateOf(t, jobs, errors);
    const problem = errors[t.id] || (typeof job?.error === 'string' ? job.error : '');
    const badge = taskBadgeState(t, job, errors[t.id]);
    const rentalBlocked = (t.id === 'rent' && jobs.rentalMatch?.running) || (t.id === 'rentalMatch' && jobs.rent?.running);
    const lastRun = relativeTime(job?.finished_at);
    const lastRunTitle = absoluteTime(job?.finished_at);
    const issues = [...(job?.errors || []), ...(job?.truncated || [])];
    const isReview = (e: (typeof issues)[number]) => t.id === 'amap' && e.state === 'review' && e.reason !== 'results_incomplete';
    const isMissing = (e: (typeof issues)[number]) => t.id === 'amap' && e.state === 'not_found';
    const reviewIssues = issues.filter(isReview);
    const missingIssues = issues.filter(isMissing);
    const retryIssues = issues.filter(e => !isReview(e) && !isMissing(e));
    const output = formatMetrics(taskOutputMetrics(t, job));
    const detailMetrics = formatMetrics(taskDetailMetrics(t, job));
    const expanded = !!expandedTasks[t.id];
    return <div key={t.id} className="directory-task-row" data-state={state}>
      <div className="directory-task-row-head">
        <span className="directory-task-dot" aria-hidden="true" />
        <strong>{t.label}</strong>
        <button type="button" className="directory-task-help" aria-expanded={expanded}
          aria-controls={`task-detail-${t.id}`} aria-label={`${t.label} 说明`} title={t.tip}
          onClick={() => onToggleTask(t.id)}>?</button>
        <span className="directory-task-badge" data-tone={badge.tone}>{badge.label}</span>
        {(output || lastRun) && <div className="directory-task-metrics">
          {output && <span>{output}</span>}
          {lastRun && <span title={lastRunTitle || undefined}>上次结束 {lastRun}</span>}
        </div>}
        <div className="directory-task-actions"><button className={`btn ${running ? 'btn-secondary' : 'btn-primary'}`} disabled={busy || (!active && !running) || !!rentalBlocked}
          onClick={() => (running ? action(t.path, 'DELETE') : action(t.path, 'POST', t.id === 'amap' ? { mode: 'refresh_all' } : t.id === 'rentalMatch' ? { mode: 'full' } : t.body))}>
          {running ? t.stop : t.id === 'tmsf' ? '更新全部资料' : t.id === 'amap' ? '更新全部' : t.id === 'rentalMatch' ? '全量匹配' : t.id === 'rent' ? t.label : '开始'}</button>
        {t.id === 'rentalMatch' && <button className="btn btn-secondary" data-rental-incremental
          disabled={busy || !active || running || !!rentalBlocked || !job?.incremental_count}
          onClick={() => action(t.path, 'POST', { mode: 'incremental' })}>{continueLabel('继续匹配', job?.incremental_count)}</button>}
        {t.id === 'rent' && <button className="btn btn-secondary" disabled={busy || !active || running || !!rentalBlocked || !job?.continuable}
          onClick={() => action(t.path, 'POST', { mode: 'continue' })}>{continueLabel('继续采集', job?.continuable, '剩余')}</button>}
        {t.id === 'tmsf' && <button className="btn btn-secondary" disabled={busy || !active || running || !job?.continuable}
          onClick={() => action(t.path, 'POST', { ...t.body, mode: 'continue' })}>{continueLabel('继续采集', job?.continuable)}</button>}
        {t.id === 'amap' && <button className="btn btn-secondary" disabled={busy || !active || running || !job?.continuable}
          onClick={() => action(t.path, 'POST', { mode: 'continue' })}>{continueLabel('继续匹配', job?.continuable)}</button>}</div>
      </div>
      <div className="directory-task-detail" id={`task-detail-${t.id}`} hidden={!expanded}>
        <p className="directory-task-hint">{t.hint}</p>
        {t.detail && <p className="directory-task-hint">{t.detail}</p>}
        {job?.stage && <p className="directory-task-sub">当前阶段：{stageLabels[job.stage]}</p>}
        {detailMetrics && <p className="directory-task-sub">{detailMetrics}</p>}
        {t.id === 'tmsf' && job?.position_followup?.state === 'started' && <p className="directory-task-sub">已自动衔接主体匹配（{job.position_followup.targets || 0} 项），进度见地点匹配任务。</p>}
        {t.id === 'tmsf' && job?.position_followup?.state === 'pending' && <p className="directory-task-sub">主体匹配待继续：{job.position_followup.message}</p>}
        {t.id === 'rentalMatch' && job?.diagnostics && <p className="directory-task-sub">
          {job.mode === 'full' ? '全量匹配' : '继续匹配'} · 实际请求 {job.diagnostics.requests || 0} · 复用结果 {job.diagnostics.cache_hits || 0}
          {job.current_community_name && ` · 当前：${job.current_community_name}`}
          {job.current_step && ` · ${{ search: '搜索小区', homepage: '核对主页', resolving_entry: '寻找租房入口', listing_owner: '核验房源', listing_owner_from_list: '核验列表' }[job.current_step] || '正在处理'}`}
        </p>}
        {t.id === 'rent' && running && typeof job?.processed === 'number' && <p className="directory-task-sub" role="status">
          已处理 {job.processed}{job.total !== undefined ? ` / ${job.total}` : ''} · 成功 {job.success ?? 0} · 失败 {job.failed ?? 0}
          {job.current_community_id && ` · 当前：${job.current_community_id}`}
        </p>}
        {t.id === 'rent' && !running && typeof job?.continuable === 'number' && job.continuable > 0 && <p className="directory-task-sub">还有 {job.continuable} 个小区待采集（尚未采集、失败或未完成）；继续采集会跳过已完成项，保留现有成功数据。</p>}
        {t.id === 'rent' && rentalRefreshDiagnostics(job) && <p className="directory-task-sub">{rentalRefreshDiagnostics(job)}</p>}
        {t.id === 'amap' && !!job?.skipped_by_state && Object.keys(job.skipped_by_state).length > 0 &&
          <p className="directory-task-sub">未参与本轮 {job.skipped || 0}（{Object.entries(job.skipped_by_state).map(([k, v]) => `${positionLabels[k] || k} ${v}`).join(' · ')}）</p>}
      </div>
      {problem && <p className="directory-task-problem" data-state={state}><span role="alert">{problem}</span></p>}
      {!!job?.evidence_issues?.length && <details className="directory-task-sub"><summary>资料待核对（{job.evidence_issues.length}）</summary>
        {job.evidence_issues.map((item, index) => <p key={index}>{item.name && `${item.name}：`}{item.message}</p>)}</details>}
      {reviewIssues.length > 0 && <details className="directory-task-sub"><summary>待人工确认地点（{reviewIssues.length}）</summary>
        <p>请在列表中查看地点与类型，核对后选择主体；待确认是正常审核步骤。</p>
        {reviewIssues.map((e, i) => <p key={i}>{'name' in e && e.name ? `${e.name}：` : ''}{e.message.startsWith('未找到唯一可靠位置：') ? '候选地点需人工核对，请查看资料并选择主体' : e.message}</p>)}</details>}
      {missingIssues.length > 0 && <details className="directory-task-sub"><summary>未找到主体地点（{missingIssues.length}）</summary>
        <p>可补充别名后重新查询，或查看相关地点类型；未找到不代表非住宅。</p>
        {missingIssues.map((e, i) => <p key={i}>{'name' in e && e.name ? `${e.name}：` : ''}{e.message}</p>)}</details>}
      {retryIssues.length > 0 && <details className="directory-task-sub"><summary>{t.id === 'amap' ? '查询未完成（可重试）' : '本轮未完成事项（可重试）'}</summary>
        {retryIssues.map((e, i) => <p key={i}>{'name' in e && e.name ? `${e.name}：` : ''}{t.id === 'use' ? formatUseReviewMessage(e.message) : e.message}</p>)}</details>}
    </div>;
  };
  return <>
    {open && <DirectoryDialog title={scopeLabels[scope].dialog} onClose={() => onOpenChange(false)}>
      {!active && <p className="directory-warning">名单流程尚未启用，采集暂不可用。</p>}
      {taskGroups(availableTasks).map(group => group.title
        ? <section key={group.id} className="directory-task-group" aria-label={group.title}>
          <div className="directory-task-group-head"><strong>{group.title}</strong><span>{group.hint}</span></div>
          {group.tasks.map(renderTask)}
        </section>
        : renderTask(group.tasks[0]))}
    </DirectoryDialog>}
  </>;
}

/** 标题行右端的采集入口：齿轮空闲，运行/失败时以状态点替换并高亮。进度详情走悬浮说明，不占页面高度。 */
export function CollectionTasksButton({ jobs, errors, onOpen, scope = 'admission', pipeline = false }: {
  jobs: Record<string, Job | null>; errors: Record<string, string>; onOpen: () => void;
  scope?: TaskScope; pipeline?: boolean }) {
  const scoped = visibleTasks(scope, pipeline);
  const running = scoped.filter(t => jobs[t.id]?.running);
  const failed = scoped.filter(t => errors[t.id] || jobs[t.id]?.error);
  const state = running.length ? 'running' : failed.length ? 'failed' : 'idle';
  const title = running.length
    ? `运行中：${running.map(t => { const job = jobs[t.id]!; return [t.short, taskPhase(t, job), taskCounts(t, job)].filter(Boolean).join(' '); }).join('；')}`
    : failed.length ? `有采集任务失败：${failed.map(t => t.short).join('、')}` : scopeLabels[scope].dialog;
  return <button type="button" className="btn btn-secondary directory-task-gear" data-state={state} aria-haspopup="dialog"
    title={title} onClick={onOpen}>
    {state === 'idle' ? <span aria-hidden="true">⚙️</span> : <span className="directory-task-dot" aria-hidden="true" />}{scopeLabels[scope].button}
  </button>;
}

// 旧目录中的萧山候选要先能核实位置，才能满足收录条件。
export function catalogCanPosition(row: CatalogRow): boolean {
  return !row.source_record_id && (row.admission_state === 'admitted'
    || !!row.collection_pipeline_version || row.qualification === 'coverage_pending');
}

export function pipelineStageLabel(row: Pick<CatalogRow, 'workflow_state' | 'qualification' | 'position'>): string {
  if (row.workflow_state === 'pending' && row.qualification === 'type_uncertain' && row.position && !row.position.selected) {
    if (row.position.query_history) return '待重查地点';
    return row.position.state === 'not_found' ? '未找到主体地点' : row.position.state === 'error' ? '待重查地点'
      : row.position.state === 'review' ? '待确认地点' : '待匹配地点';
  }
  if (row.workflow_state === 'admitted') return '已收录';
  if (row.workflow_state === 'excluded') return '明确不收录';
  return ({ coverage_pending: '待核实街道', position_pending: '待匹配地点', position_review: '待确认地点', position_type_missing: '待补主体类型',
    manual_review: '待人工复核', use_conflict: '待确认用途', use_uncertain: '待确认用途', type_uncertain: '待确认用途',
    type_missing: '待补用途资料', type_conflict: '待核实用途', region_conflict: '待核实区域' } as Record<string, string>)[row.qualification] || '待补资料';
}

export function catalogCanExclude(row?: Pick<CatalogRow, 'admission_state' | 'workflow_state' | 'qualification' | 'source_record_id' | 'admission'> | null): boolean {
  return !!row && !row.source_record_id && !!row.admission?.revision && row.qualification !== 'manual_exclusion';
}

export function catalogCanConfirmUse(row?: CatalogRow | null): boolean {
  return !!row && !row.source_record_id && !row.deleted && !row.merged_to && !!row.admission?.revision
    && (!row.admission.auto_review_locked || !!row.admission.review_requested) && row.qualification !== 'manual_exclusion'
    && (row.admission_state !== 'admitted' || !!row.use_review?.re_review);
}

export function CatalogUseReviewSection({ row, busy, open, onToggle, onRecheck, onConfirm }: {
  row: CatalogRow; busy: boolean; open: boolean; onToggle: (open: boolean) => void;
  onRecheck: () => void; onConfirm: (body: object) => void;
}) {
  if (!row.use_review && !catalogCanConfirmUse(row)) return null;
  return <div id={`catalog-use-review-${row.community_id}`}>
    <UseReviewPanel review={row.use_review} pipeline={!!row.collection_pipeline_version}
      missingSubjectType={row.qualification === 'position_type_missing'} busy={busy}
      revision={row.admission?.revision} open={open} canConfirm={catalogCanConfirmUse(row)}
      onToggle={onToggle} onRecheck={onRecheck} onConfirm={onConfirm} />
  </div>;
}

/** 待处理行按操作三桶分类，分支顺序与 pipelineStageLabel 一致，也与后端 operation 筛选对齐：所见即所筛。 */
export function pendingOperationBucket(row: Pick<CatalogRow, 'qualification' | 'position'>): 'position' | 'use' | 'facts' {
  if (row.qualification === 'type_uncertain' && row.position && !row.position.selected) return 'position';
  if (['coverage_pending', 'position_pending', 'position_review', 'position_type_missing'].includes(row.qualification)) return 'position';
  if (['use_conflict', 'use_uncertain', 'type_uncertain'].includes(row.qualification)) return 'use';
  return 'facts';
}

function CatalogAmapType({ position }: { position?: Position }) {
  const selected = position?.selected;
  const candidates = position?.candidates || [];
  const references = position?.reference_candidates || [];
  const types = (points: typeof candidates) => Array.from(new Set(points.map(p => p.poi_type || p.poi_typecode || '类型缺失'))).join(' / ');
  if (selected) return <span>{selected.poi_type || selected.poi_typecode || '类型缺失'}</span>;
  if (candidates.length) return <span className="directory-muted">候选主体 · 待确认</span>;
  if (references.length) return <div>{types(references)}<small className="directory-muted">相关地点 · 仅供参考</small></div>;
  return <span className="directory-muted">{positionQueryLabel(position)}</span>;
}

function addressSourceLabel(c: Community): string {
  const origin = c.address_evidence?.origin;
  return origin === 'amap_subject' ? '高德主体地址' : origin === 'manual' ? '历史确认地址' : origin ? '透明售房网地址' : '';
}

export function CatalogTable({ items, excluded, pending = false, select, busy, position, exclude, review, selected, onToggle, selectPurpose = 'merge' }: { items: CatalogRow[]; excluded: boolean; pending?: boolean;
  select: (row: CatalogRow) => void; busy: boolean; position?: (row: CatalogRow) => void; exclude?: (row: CatalogRow) => void;
  review?: (kind: CatalogReviewKind, row: CatalogRow) => void;
  selected?: string[]; onToggle?: (id: string) => void; selectPurpose?: 'merge' | 'exclude' | 'resume'; }) {
  // F11: 行内「确认不收录」与详情页脚部同款两步确认——首点进入 3 秒确认态，再点才提交
  const [armedId, setArmedId] = useState<string | null>(null);
  const armedTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (armedTimer.current) clearTimeout(armedTimer.current); }, []);
  const onExcludeClick = (row: CatalogRow) => {
    if (!exclude) return;
    if (armedId !== row.community_id) {
      setArmedId(row.community_id);
      if (armedTimer.current) clearTimeout(armedTimer.current);
      armedTimer.current = setTimeout(() => setArmedId(null), 3000);
      return;
    }
    if (armedTimer.current) clearTimeout(armedTimer.current);
    setArmedId(null);
    exclude(row);
  };
  const excludeButton = (row: CatalogRow, key: string) => <button key={key} className="btn directory-exclude-action" disabled={busy}
    aria-live="polite"
    title={armedId === row.community_id ? '再点一次确认不收录（3 秒后自动取消）' : '点后需要再确认一次，避免误操作'}
    onClick={() => onExcludeClick(row)}>{armedId === row.community_id ? '再点一次确认' : '确认不收录'}</button>;
  const selectable = !!onToggle;
  return <div className="directory-table-wrap"><table className={`review-table catalog-table ${excluded ? 'catalog-excluded' : 'catalog-admitted'}${pending ? ' catalog-pending' : ''}${selectable ? ' catalog-selectable' : ''}`}><thead><tr>
    {selectable && <th>选择</th>}<th>{excluded ? '小区名称' : '小区 / 地址'}</th>{excluded && <th>区域 / 实际地址</th>}<th>{excluded ? '房屋用途' : '新房 / 二手房'}</th>
    {/* F-A6: title 放在 th 上会被读屏当作列名播报（"来源：高德地图"），来源说明留给单元格内容 */}
    <th>楼盘类型</th>{excluded && <th>{pending ? '待处理操作' : '住宅用途核对'}</th>}{excluded ? <th>{pending ? '待处理原因 / 资料状态' : '不收录原因 / 资料状态'}</th> : <th>定位结果</th>}{!excluded && <><th>法拍</th><th>租金</th></>}{pending && <th>收录决定</th>}<th>操作</th>
  </tr></thead><tbody>{items.map(c => <tr key={c.community_id}>
    {selectable && <td data-label="选择"><input type="checkbox" aria-label={`选择${c.community_name}${selectPurpose === 'exclude' ? '确认不收录' : selectPurpose === 'resume' ? '恢复自动分类' : '参与合并'}`} checked={!!selected?.includes(c.community_id)} onChange={() => onToggle?.(c.community_id)} /></td>}
    <td data-label={excluded ? '小区名称' : '小区 / 地址'}><strong className="catalog-text" title={c.community_name}>{c.community_name}</strong>{(() => { const aliases = (c.aliases ?? []).filter(a => a !== c.community_name); // F-A2: 别名与小区名同文时不重复显示
        return aliases.length > 0 ? <small className="catalog-text" title={aliases.join(' / ')}>{aliases.join(' / ')}</small> : null; })()}
      {!excluded && <><small className="catalog-text directory-muted" title={c.address || '实际地址还没有从来源资料里匹配到，需要人工核对后补全'}>{[c.district, c.coverage_street].filter(Boolean).join(' · ') || '区域待补'} · {c.address || '地址待主体匹配'}</small><small className="directory-muted">{addressSourceLabel(c)}</small></>}</td>
    {excluded && <td data-label="区域 / 实际地址">{[c.district, c.coverage_street].filter(Boolean).join(' · ') || '区域待补'}<small className="catalog-text" title={c.address || '实际地址还没有从来源资料里匹配到，需要人工核对后补全'}>{c.address || '地址待主体匹配'}</small><small className="directory-muted">{addressSourceLabel(c)}</small></td>}
    <td data-label={excluded ? '房屋用途' : '新房 / 二手房'}>{excluded
      ? c.property_types?.join(' / ') || c.effective_property_type || [...new Set(c.sources?.filter(s => s.source === 'tmsf').map(s => s.property_type).filter(Boolean))].join(' / ') || '用途资料缺失'
      : marketLabels[c.market_state || 'unknown'] || marketLabels.unknown}</td>
    <td data-label="楼盘类型"><CatalogAmapType position={c.position} /></td>
    {excluded && <td data-label={pending ? '待处理操作' : '住宅用途核对'}><div className="catalog-inline">
      {pending && <span className={`directory-badge directory-op-${pendingOperationBucket(c)}`}>{pipelineStageLabel(c)}</span>}
      {!pending && <UseReviewBadge review={c.use_review} compact />}
      {!pending && c.collection_pipeline_version && <small className="catalog-text">{pipelineStageLabel(c)}</small>}
      {!pending && c.use_review?.auto_skip_reason && <small className="catalog-text directory-muted">{c.use_review.auto_skip_reason}</small>}
      {!pending && c.use_review?.re_review && <small className="catalog-text directory-muted">有新证据待复审</small>}</div></td>}
    {excluded && <td data-label={pending ? '待处理原因 / 资料状态' : '不收录原因 / 资料状态'}>{c.exclusion_reason}<small>{c.facts_state === 'incomplete' ? '资料待补，可重新获取' : pending ? '待核对' : '条件不符'}</small></td>}
    {!excluded && <td data-label="定位结果"><div className="catalog-inline"><PositionBadge position={c.position} compact />{c.position?.state === 'review' && <button className="btn btn-secondary" disabled={busy} onClick={() => (position || select)(c)}>确认位置</button>}</div></td>}
    {!excluded && <><td data-label="法拍"><AuctionCoverage value={c.coverage?.auction} onView={() => select(c)} /></td>
      <td data-label="租金"><RentalCoverage value={c.coverage?.rental} /></td></>}
    {pending && <td data-label="收录决定">{catalogCanExclude(c) && exclude ? excludeButton(c, 'pending') : <span className="directory-muted">需先补齐身份</span>}</td>}
    <td data-label="操作"><div className="catalog-inline catalog-row-actions"><button className="btn btn-secondary" onClick={() => select(c)}>查看资料</button>
      {review && <CatalogReviewAction row={c} busy={busy} action={review} />}
      {!excluded && exclude && catalogCanExclude(c) && excludeButton(c, 'admitted')}
    </div></td>
  </tr>)}</tbody></table></div>;
}

function AuctionPanel({ row, target, onTargetChange }: { row: Auction;
  target: string; onTargetChange: (value: string) => void }) {
  const [keyword, setKeyword] = useState('');
  const district = (row.district || '滨江').replace(/区$/, '');
  const [targets, setTargets] = useState<Community[]>(row.candidates);
  const [error, setError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    const timer = setTimeout(() => {
      workflowRequest<Page<Community>>(`/directory/workflow/catalog?state=admitted&page_size=100&district=${encodeURIComponent(district)}&q=${encodeURIComponent(keyword)}`, 'GET', undefined, controller.signal)
        .then(p => { if (!controller.signal.aborted) { setTargets(p.items); setError(''); } })
        .catch(e => { if (!controller.signal.aborted) setError(e.message); });
    }, 200);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [keyword, district]);
  return <><p>{district} · {row.address || '法拍地址缺失'}</p><p className="directory-warning">{row.reason}</p>
    {safeDirectoryLink(row.source_url) && <a href={row.source_url} target="_blank" rel="noopener noreferrer">查看来拍呀原文 ↗</a>}
    <p>房产来源 ID：{row.source_id} · {row.auction_ids?.length || 0} 条拍卖轮次</p>
    {row.rounds?.map(r => <p key={r.auction_id}>{r.round ? `第${r.round}轮 · ` : ''}{r.title || r.auction_id}</p>)}
    <label>搜索已收录小区<input value={keyword} onChange={e => { setKeyword(e.target.value); onTargetChange(''); }} /></label>
    <label>关联到<select value={target} onChange={e => onTargetChange(e.target.value)}><option value="">请选择已收录小区</option>
      {targets.filter(c => (c.district || '滨江').replace(/区$/, '') === district).map(c => <option value={c.community_id} key={c.community_id}>{c.community_name} · {c.coverage_street || district} · {c.address || '地址待核对'}</option>)}</select></label>
    <p className="directory-muted">这里只建立法拍关联；找不到目标时可先跳过，不会新增住宅。绑定后可在已收录小区的资料弹框中解除，解除后会回到待关联列表重新核对。</p>
    {error && <p role="alert">{error}</p>}
  </>;
}

export default function DirectoryFlowWorkspace({ onChanged, initialMode = 'admitted', focusPosition = null }: { onChanged: () => void; initialMode?: string; focusPosition?: { communityId: string; key: number } | null }) {
  const [mode, setMode] = useState(initialMode);
  const [filters, setFilters] = useState<CatalogFilterValues>(() => ({ ...emptyCatalogFilters(), district: '滨江' }));
  const [page, setPage] = useState(1);
  const [useConfirmOpen, setUseConfirmOpen] = useState(false);
  const [propertyTypes, setPropertyTypes] = useState<string[]>([]);
  const [showSkipped, setShowSkipped] = useState(false);
  const [summary, setSummary] = useState<Summary | null>(null); const [items, setItems] = useState<CatalogRow[]>([]);
  const [auctions, setAuctions] = useState<Auction[]>([]); const [total, setTotal] = useState(0);
  const [jobs, setJobs] = useState<Record<string, Job | null>>({}); const [jobErrors, setJobErrors] = useState<Record<string, string>>({});
  const [error, setError] = useState(''); const [notice, setNotice] = useState(''); const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false); const [revision, setRevision] = useState(0);
  // F10: 单行「确认不收录」成功后的轻量撤销条, 8 秒自消; 撤销走 resume 恢复自动分类
  const [undoExclude, setUndoExclude] = useState<CatalogRow | null>(null);
  const [updatingTmsf, setUpdatingTmsf] = useState(false);
  const [tasksOpen, setTasksOpen] = useState(false);
  const [expandedTasks, setExpandedTasks] = useState<Record<string, boolean>>({});
  const [selection, setSelection] = useState<string[]>([]);
  const [mergeOpen, setMergeOpen] = useState(false); const [mergeRows, setMergeRows] = useState<CatalogRow[]>([]);
  const [detail, setDetail] = useState<CatalogRow | null>(null); const [auction, setAuction] = useState<Auction | null>(null);
  // F12: 待处理队列以「不收录」为主力，勾选后可批量确认；批量也走两步确认防误点
  const [batchExcludeArmed, setBatchExcludeArmed] = useState(false);
  const batchTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // F13: 不收录列表同样支持勾选批量恢复自动分类，与行内「恢复自动分类」同一提交路径；同样两步确认
  const [batchRestoreArmed, setBatchRestoreArmed] = useState(false);
  const restoreTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (restoreTimer.current) clearTimeout(restoreTimer.current); }, []);
  useEffect(() => () => { if (batchTimer.current) clearTimeout(batchTimer.current); }, []);
  // 法拍关联目标提到父级：动作按钮统一放弹层 footer（与详情弹层同位置），面板内只保留搜索与选择
  const [auctionTarget, setAuctionTarget] = useState('');
  // F10: 「确认不收录」一步生效且不可逆, 详情页脚部先点一次进入 3 秒确认态, 再点才真正提交
  const [excludeArmed, setExcludeArmed] = useState(false);
  const excludeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (excludeTimer.current) clearTimeout(excludeTimer.current); }, []);
  // F-A7: 撤销条 8 秒倒计时; 鼠标悬停或焦点在条上时暂停, 别让人移开视线就丢机会
  const [undoPaused, setUndoPaused] = useState(false);
  useEffect(() => {
    if (!undoExclude || undoPaused) return;
    const timer = setTimeout(() => setUndoExclude(null), 8000);
    return () => clearTimeout(timer);
  }, [undoExclude, undoPaused]);
  const detailVersion = useRef(0);
  const finishes = useRef<Record<string, string>>({});
  const optimistic = useRef<string | null>(null);
  const changed = () => { detailVersion.current += 1; setRevision(v => v + 1); setDetail(null); setAuction(null); onChanged(); };
  const flowActive = summary?.active;
  const pipeline = !!summary?.pipeline;
  // Counts depend on search scope and data changes, not the current page or
  // classification filter. A slow count must not hold up an already active list.
  useEffect(() => {
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const counts = await workflowRequest<Summary>(`/directory/workflow/summary?${new URLSearchParams({ q: filters.q, district: filters.district })}`, 'GET', undefined, controller.signal);
        if (controller.signal.aborted) return;
        setSummary(counts);
        if (!counts.active) setLoading(false);
      } catch (e) { if (!controller.signal.aborted) { setError(e instanceof Error ? e.message : '统计加载失败'); setLoading(false); } }
    }, 200);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [filters.q, filters.district, revision]);
  useEffect(() => {
    if (!flowActive) return;
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      try {
        if (mode === 'rental') { setLoading(false); return; }
        const path = mode === 'auctions' ? `/directory/workflow/auctions?${new URLSearchParams({ q: filters.q, page: String(page), include_skipped: String(showSkipped) })}`
          : `/directory/workflow/catalog?${new URLSearchParams({ ...catalogScope(mode, pipeline), page: String(page), ...catalogFilterParams(mode, filters) })}`;
        const packet = await workflowRequest<Page<CatalogRow> | Page<Auction>>(path, 'GET', undefined, controller.signal);
        if (controller.signal.aborted) return;
        if (page > 1 && (page - 1) * 30 >= packet.total) { setPage(Math.max(1, Math.ceil(packet.total / 30))); return; }
        if (mode === 'auctions') setAuctions((packet as Page<Auction>).items); else setItems((packet as Page<CatalogRow>).items);
        if (mode === 'excluded' || mode === 'pending') setPropertyTypes(packet.property_types || []);
        setTotal(packet.total); setError(''); setLoading(false);
      } catch (e) { if (!controller.signal.aborted) { setError(e instanceof Error ? e.message : '名单加载失败'); setLoading(false); } }
    }, 200);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [mode, filters, page, showSkipped, revision, flowActive, pipeline]);
  useEffect(() => {
    if (!summary?.active) return;
    const controller = new AbortController(); let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      await Promise.allSettled(tasks.map(async t => {
        try {
          const next = normalizeCollectionJob(await workflowRequest<IncomingJob | null>(t.path, 'GET', undefined, controller.signal));
          if (controller.signal.aborted) return;
          setJobs(v => optimistic.current === t.id ? v : { ...v, [t.id]: next }); setJobErrors(v => ({ ...v, [t.id]: '' }));
          const mark = next?.finished_at || '';
          if (mark && finishes.current[t.id] !== undefined && finishes.current[t.id] !== mark) {
            setRevision(v => v + 1); onChanged();
          }
          finishes.current[t.id] = mark;
        } catch (e) { if (!controller.signal.aborted) setJobErrors(v => ({ ...v, [t.id]: e instanceof Error ? e.message : '状态查询失败' })); }
      }));
      if (!controller.signal.aborted) timer = setTimeout(poll, 3000);
    }
    void poll(); return () => { controller.abort(); clearTimeout(timer); };
  }, [summary?.active, onChanged]);
  async function action(path: string, method: string, body?: object, successMessage?: string) {
    setBusy(true); setError(''); setNotice('');
    const task = tasks.find(t => t.path === path);
    const prev = task ? jobs[task.id] : null;
    if (task && method === 'POST') {
      optimistic.current = task.id;
      setJobs(v => ({ ...v, [task.id]: { ...(prev || { running: false, phase: 'idle' }), running: true, phase: 'running' } }));
    }
    try {
      const outcome = await workflowRequest<{ errors?: string[] } | null>(path, method, body);
      if (!task) setNotice(outcome?.errors?.length ? `部分资料已保存：${outcome.errors.join('；')}` : successMessage || (path.endsWith('/retry') ? '资料已更新，名单已重新分类。' : '操作已受理，采集结果请查看对应进度。'));
      changed();
      if (task) {
        const next = normalizeCollectionJob(await workflowRequest<IncomingJob | null>(path));
        setJobs(v => ({ ...v, [task.id]: next }));
      }
    } catch (e) {
      if (task && method === 'POST') setJobs(v => ({ ...v, [task.id]: prev }));
      setError(e instanceof Error ? e.message : '操作失败'); setRevision(v => v + 1);
    }
    finally { optimistic.current = null; setBusy(false); }
  }
  function changeMode(value: string) { setMode(value); setPage(1); setFilters(current => catalogFiltersForMode(current)); setLoading(true); setDetail(null); setAuction(null); setAuctionTarget(''); detailVersion.current += 1; setSelection([]); setMergeOpen(false); setBatchExcludeArmed(false); setBatchRestoreArmed(false); if (batchTimer.current) clearTimeout(batchTimer.current); if (restoreTimer.current) clearTimeout(restoreTimer.current); }
  async function select(row: CatalogRow) {
    const version = ++detailVersion.current;
    setError(''); setNotice(''); setDetail(row); setAuction(null);
    setUseConfirmOpen(catalogCanConfirmUse(row) && ['position_type_missing', 'use_conflict', 'use_uncertain'].includes(row.qualification));
    try {
      const path = `/directory/workflow/catalog/${encodeURIComponent(row.community_id)}`;
      const value = await workflowRequest<CatalogRow>(path);
      if (catalogCanPosition(value)) value.position = await workflowRequest<Position>(path + '/position');
      if (detailVersion.current === version) setDetail(value);
    }
    catch (e) { if (detailVersion.current === version) setError(e instanceof Error ? e.message : '详情加载失败'); }
  }
  // 地图侧"去核对定位"跳转: 按小区直接打开资料弹框(定位面板在弹框内), 不必在分页列表里找
  useEffect(() => {
    if (!focusPosition) return;
    const cid = focusPosition.communityId;
    let cancelled = false;
    (async () => {
      try {
        const row = await workflowRequest<CatalogRow>(`/directory/workflow/catalog/${encodeURIComponent(cid)}`);
        if (cancelled) return;
        setMode('admitted');
        await select(row);
      } catch (e) {
        if (!cancelled) setError(e instanceof Error ? e.message : '定位资料加载失败');
      }
    })();
    return () => { cancelled = true; };
  }, [focusPosition]);

  async function updateTmsfDetails() {
    if (!detail || busy || jobs.tmsf?.running) return;
    const version = detailVersion.current;
    const path = `/directory/workflow/catalog/${encodeURIComponent(detail.community_id)}`;
    setBusy(true); setUpdatingTmsf(true); setError(''); setNotice('');
    try {
      const outcome = await workflowRequest<{ community_id?: string; errors?: string[] }>(path + '/retry', 'POST');
      setRevision(v => v + 1); onChanged();
      const freshPath = outcome?.community_id ? `/directory/workflow/catalog/${encodeURIComponent(outcome.community_id)}` : path;
      const fresh = await workflowRequest<CatalogRow>(freshPath);
      if (catalogCanPosition(fresh)) {
        fresh.position = await workflowRequest<Position>(freshPath + '/position');
      }
      if (detailVersion.current === version) {
        setDetail(fresh);
        setNotice(outcome?.errors?.length ? `透明售房网资料部分更新：${outcome.errors.join('；')}`
          : '透明售房网资料已更新，收录状态已重新计算。');
      }
    } catch (e) {
      if (detailVersion.current === version) setError(e instanceof Error ? e.message : '透明售房网资料更新失败，请重试');
    } finally { setBusy(false); setUpdatingTmsf(false); }
  }
  async function positionAction(body: object) {    if (!detail) return;
    const cid = detail.community_id; const version = detailVersion.current;
    setBusy(true); setError('');
    try {
      const position = await workflowRequest<Position>(`/directory/workflow/catalog/${encodeURIComponent(cid)}/position/confirm`, 'POST', body);
      const fresh = await workflowRequest<CatalogRow>(`/directory/workflow/catalog/${encodeURIComponent(cid)}`);
      if (detailVersion.current === version) setDetail({ ...fresh, position });
      setRevision(v => v + 1); onChanged();
    } catch (e) { setError(e instanceof Error ? e.message : '定位操作失败，请刷新'); }
    finally { setBusy(false); }
  }
  async function queryDetailPosition() {
    if (!detail || busy) return;
    const version = detailVersion.current;
    const path = `/directory/workflow/catalog/${encodeURIComponent(detail.community_id)}`;
    setBusy(true); setError(''); setNotice('');
    try {
      const position = await workflowRequest<Position & { errors?: string[] }>(path + '/position/query', 'POST');
      const fresh = await workflowRequest<CatalogRow>(path);
      if (detailVersion.current === version) {
        setDetail({ ...fresh, position });
        setNotice(position.errors?.length ? position.errors.join('；') : '地点与类型已保存，收录状态已重新计算。');
      }
      setRevision(v => v + 1); onChanged();
    } catch (e) { setError(e instanceof Error ? e.message : '地点匹配失败'); }
    finally { setBusy(false); }
  }
  async function reviewAction(kind: 'recheck' | 'confirm', body?: object) {
    if (!detail) return;
    const cid = detail.community_id; const version = detailVersion.current;
    setBusy(true); setError(''); setNotice('');
    try {
      if (kind === 'recheck') {
        const outcome = await workflowRequest<{ errors?: string[] }>(`/directory/workflow/catalog/${encodeURIComponent(cid)}/use-review`, 'POST');
        setNotice(outcome?.errors?.length ? `查询完成：${outcome.errors.map(formatUseReviewMessage).join('；')}` : '用途核对完成，名单已重新分类。');
      } else {
        await workflowRequest(`/directory/workflow/catalog/${encodeURIComponent(cid)}/use-review/confirm`, 'POST', body);
        setNotice('用途已确认，名单已重新分类。');
        setUseConfirmOpen(false);
      }
      const fresh = await workflowRequest<CatalogRow>(`/directory/workflow/catalog/${encodeURIComponent(cid)}`);
      if (fresh.collection_pipeline_version && !fresh.source_record_id) fresh.position = await workflowRequest<Position>(`/directory/workflow/catalog/${encodeURIComponent(cid)}/position`);
      if (detailVersion.current === version) setDetail(fresh);
      setRevision(v => v + 1); onChanged();
    } catch (e) { setError(e instanceof Error ? e.message : '用途操作失败，请刷新'); }
    finally { setBusy(false); }
  }
  async function admissionAction(kind: 'exclude' | 'resume' | CatalogReviewKind, target = detail): Promise<boolean> {
    if (!target) return false;
    const rev = target.admission?.revision;
    if (!rev) { setError('缺少审核版本，请刷新后重试'); return false; }
    setBusy(true); setError('');
    try {
      await workflowRequest(`/directory/workflow/catalog/${encodeURIComponent(target.community_id)}/${kind}`, 'POST', { revision: rev, reason: kind === 'exclude' ? '人工确认不收录' : '' });
      setNotice(kind === 'exclude' ? '已转为不收录，自动流程不会再收录；可在不收录列表重新审核。'
        : kind === 'reopen-review' ? '已移到待处理。核对资料、位置和用途后，请完成审核或确认不收录。'
        : '审核已完成，已按当前资料重新分类；符合全部条件才会收录。');
      changed();
      // F10: 单行不收录成功后给 8 秒轻量撤销条(走 resume 恢复自动分类); 批量不触发
      if (kind === 'exclude') setUndoExclude(target);
      if (kind === 'reopen-review') changeMode('pending');
      return true;
    } catch (e) { setError(e instanceof Error ? e.message : '操作失败，请刷新'); return false; }
    finally { setBusy(false); }
  }
  // F10: 撤销——重新拉取该行(拿到 exclude 后的新 revision), 再走 resume 恢复自动分类
  async function undoExcludeAction() {
    const row = undoExclude;
    if (!row) return;
    setUndoExclude(null);
    setBusy(true); setError('');
    try {
      const fresh = await workflowRequest<CatalogRow>(`/directory/workflow/catalog/${encodeURIComponent(row.community_id)}`);
      const ok = await admissionAction('resume', fresh);
      if (!ok) setNotice('撤销未生效：恢复自动分类失败，请到不收录列表重新审核。');
    } catch (e) { setError(e instanceof Error ? e.message : '撤销失败，请到不收录列表重新审核'); }
    finally { setBusy(false); }
  }
  async function unlinkAuctionSource(sourceId: string) {
    if (!detail) return;
    const cid = detail.community_id; const version = detailVersion.current;
    setBusy(true); setError('');
    try {
      await workflowRequest(`/directory/sources/${encodeURIComponent(sourceId)}/associate?community_id=${encodeURIComponent(cid)}`, 'DELETE');
      const fresh = await workflowRequest<CatalogRow>(`/directory/workflow/catalog/${encodeURIComponent(cid)}`);
      if (detailVersion.current === version) setDetail(fresh);
      setNotice('已解除法拍关联，该记录回到法拍待关联列表。');
      setRevision(v => v + 1); onChanged();
    } catch (e) { setError(e instanceof Error ? e.message : '解除失败，请重试'); }
    finally { setBusy(false); }
  }
  const resumeAdmission = !!detail && !detail.collection_pipeline_version && detail.admission_state !== 'admitted' && !detail.source_record_id && detail.qualification === 'manual_exclusion';
  const canExclude = catalogCanExclude(detail);
  // F10: 两次点击才生效——第一次进入 3 秒确认态, 第二次真正提交; 换小区/关弹层自动解除
  function armOrExclude() {
    if (!excludeArmed) {
      setExcludeArmed(true);
      if (excludeTimer.current) clearTimeout(excludeTimer.current);
      excludeTimer.current = setTimeout(() => setExcludeArmed(false), 3000);
      return;
    }
    if (excludeTimer.current) clearTimeout(excludeTimer.current);
    setExcludeArmed(false);
    if (detail) void admissionAction('exclude', detail);
  }
  const maintenance = mode === 'rental' || mode === 'auctions';
  // 采集任务按页签分流: 收录审核页放名单与资料类, 小区数据维护页放租金与法拍类
  const scope: TaskScope = maintenance ? 'maintenance' : 'admission';
  const selectedRows = items.filter(c => selection.includes(c.community_id));
  const batchExcludeTargets = selectedRows.filter(catalogCanExclude);
  // F13: 可恢复 = 有审核版本（resume 需要 revision）；没有版本资料的行无法恢复，不占名额
  const batchRestoreTargets = selectedRows.filter(c => c.admission?.revision != null);
  // F13: 批量恢复 = 对选中且有审核版本的小区逐条提交 resume，首点进入 3 秒确认态
  async function batchRestore() {
    if (!batchRestoreArmed) {
      setBatchRestoreArmed(true);
      if (restoreTimer.current) clearTimeout(restoreTimer.current);
      restoreTimer.current = setTimeout(() => setBatchRestoreArmed(false), 3000);
      return;
    }
    if (restoreTimer.current) clearTimeout(restoreTimer.current);
    setBatchRestoreArmed(false);
    for (const row of batchRestoreTargets) await admissionAction('resume', row);
    setSelection([]);
  }
  // F12: 批量不收录 = 对选中且可操作的小区逐条提交（逐条保留版本与理由），首点进入 3 秒确认态
  async function batchExclude() {
    if (!batchExcludeArmed) {
      setBatchExcludeArmed(true);
      if (batchTimer.current) clearTimeout(batchTimer.current);
      batchTimer.current = setTimeout(() => setBatchExcludeArmed(false), 3000);
      return;
    }
    if (batchTimer.current) clearTimeout(batchTimer.current);
    setBatchExcludeArmed(false);
    for (const row of batchExcludeTargets) await admissionAction('exclude', row);
    setSelection([]);
  }
  return <section className="directory-page review-workspace" aria-label={maintenance ? '小区数据维护' : '小区收录审核'}>
    {summary?.active === false && <p role="alert" className="directory-warning">新版名单流程尚未启用。需先备份线上数据并核对迁移预演；旧小区和历史数据不会自动删除或重置。</p>}
    <CollectionControls active={!!summary?.active} pipeline={summary?.pipeline} scope={scope} jobs={jobs} errors={jobErrors} busy={busy} action={(...args) => void action(...args)} open={tasksOpen} onOpenChange={setTasksOpen}
      expandedTasks={expandedTasks} onToggleTask={id => setExpandedTasks(current => ({ ...current, [id]: !current[id] }))} />
    {/* 采集入口放在页签行右侧，省掉一行独立标题的高度 */}
    <div className="directory-tabs-row">
      {maintenance ? <MaintenanceTabs summary={summary} mode={mode} onChange={changeMode} /> :
        <CatalogTabs summary={summary} mode={mode} onChange={changeMode} />}
      <CollectionTasksButton scope={scope} pipeline={!!summary?.pipeline} jobs={jobs} errors={jobErrors} onOpen={() => setTasksOpen(true)} />
    </div>
    {mode !== 'rental' && <CatalogFilters mode={mode} values={filters} propertyTypes={propertyTypes} total={total} loading={loading}
      onChange={(key, value) => { setFilters(current => ({ ...current, [key]: value })); setPage(1); setLoading(true); setSelection([]); }}
      onRemove={key => { setFilters(current => ({ ...current, [key]: '' })); setPage(1); setLoading(true); setSelection([]); }}
      onClear={() => { setFilters(emptyCatalogFilters()); setPage(1); setLoading(true); setSelection([]); }}
      onRefresh={() => { setLoading(true); setRevision(v => v + 1); }}
      extra={<>
        {mode === 'auctions' && <label><input type="checkbox" checked={showSkipped} onChange={e => { setShowSkipped(e.target.checked); setPage(1); }} />包含已跳过</label>}
        {mode === 'auctions' && <button className="btn btn-secondary" disabled={busy || !summary?.active} onClick={() => void action('/auctions/associations/sync', 'POST')}>同步历史法拍 / 重试</button>}
      </>} />}
    {error && !detail && !auction && <p role="alert" className="directory-warning">{error}</p>}{notice && <p role="status">{notice}</p>}
    {/* F10: 单行不收录后的 8 秒撤销条, 走 resume 恢复自动分类 */}
    {undoExclude && <div role="status" className="directory-filter-summary" style={{ gap: '12px', alignItems: 'center' }}
      onMouseEnter={() => setUndoPaused(true)} onMouseLeave={() => setUndoPaused(false)}
      onFocusCapture={() => setUndoPaused(true)} onBlurCapture={() => setUndoPaused(false)}>
      <span>已将「{undoExclude.community_name}」转为不收录。</span>
      <button className="btn" disabled={busy} onClick={() => void undoExcludeAction()}>撤销</button>
      {undoPaused && <span className="directory-muted">（悬停中，倒计时已暂停）</span>}
    </div>}
    {mode === 'rental' ? (summary?.active ? <RentalAssociationReview onChanged={changed} /> :
      <p role="status" className="directory-muted">名单流程尚未启用，暂无租金待处理清单。</p>) :
    <div className="directory-workspace"><div className="directory-list-panel">
      {loading ? <div role="status" aria-label="加载名单中"><div className="directory-skeleton-row" /><div className="directory-skeleton-row" /><div className="directory-skeleton-row" /></div> : summary?.active && <>
        {selectedRows.length > 0 && <div className="directory-actions directory-batch">
          <span className="directory-muted">已选 {selectedRows.length} 条</span>
          {mode === 'admitted' ? <>
            {selectedRows.length >= 2 && <button className="btn btn-primary" onClick={() => { setMergeRows(selectedRows); setMergeOpen(true); }}>合并所选（{selectedRows.length}）</button>}
            {selectedRows.length < 2 && <span className="directory-muted">选满 2 条可合并</span>}
          </> : mode === 'excluded'
            ? <button className="btn btn-secondary" disabled={busy || batchRestoreTargets.length === 0}
              aria-live="polite"
              title={batchRestoreTargets.length === 0 ? '所选行都没有可恢复的审核版本' : '对已选小区逐条恢复自动分类，是否收录仍由资料判定；需要再点一次确认'}
              onClick={() => void batchRestore()}>{batchRestoreArmed ? `再点一次确认（${batchRestoreTargets.length}）` : `恢复自动分类（${batchRestoreTargets.length}）`}</button>
            : <button className="btn directory-exclude-action" disabled={busy || batchExcludeTargets.length === 0}
            aria-live="polite"
            title={batchExcludeTargets.length === 0 ? '所选行暂不可不收录（需先补齐身份）' : '对已选小区逐条提交不收录，需要再点一次确认'}
            onClick={() => void batchExclude()}>{batchExcludeArmed ? `再点一次确认（${batchExcludeTargets.length}）` : `确认不收录所选（${batchExcludeTargets.length}）`}</button>}
          <button className="btn btn-secondary" onClick={() => setSelection([])}>取消选择</button>
        </div>}
        {mode !== 'auctions' ? <CatalogTable items={items} excluded={mode !== 'admitted'} pending={mode === 'pending'} select={row => void select(row)}
          exclude={row => void admissionAction('exclude', row)}
          review={(kind, row) => void admissionAction(kind, row)}
          busy={busy || !!jobs.amap?.running} position={row => void select(row)}
          selected={mode === 'admitted' || mode === 'pending' || mode === 'excluded' ? selection : undefined}
          onToggle={mode === 'admitted' || mode === 'pending' || mode === 'excluded' ? (id => setSelection(v => v.includes(id) ? v.filter(k => k !== id) : [...v, id])) : undefined}
          selectPurpose={mode === 'pending' ? 'exclude' : mode === 'excluded' ? 'resume' : 'merge'} />
          : <div className="directory-table-wrap"><table className="review-table"><thead><tr><th>地址</th><th>轮次</th><th>待关联原因</th><th>操作</th></tr></thead><tbody>{auctions.map(r => <tr key={r.id}>
            <td data-label="地址">{r.district || '滨江'} · {r.address || r.name || '暂无地址'}</td><td data-label="轮次">{r.auction_ids?.length || 0} 条轮次{r.skipped ? ' · 已跳过' : ''}</td><td data-label="待关联原因">{r.reason}</td>
            <td data-label="操作"><button className="btn btn-secondary" onClick={() => { detailVersion.current += 1; setError(''); setAuction(r); setDetail(null); }}>核对关联</button></td></tr>)}</tbody></table></div>}
        {total === 0 && (mode === 'admitted' && !filters.q ? <div className="directory-empty">
          <p>还没有已收录小区。</p>
          <p className="directory-muted">先在「收录采集」里扫描名单；住宅候选确认收录后才会出现在这里。</p>
          <button className="btn btn-primary" onClick={() => setTasksOpen(true)}>打开收录采集</button>
        </div> : <p className="directory-empty">没有符合条件的记录。</p>)}
        {/* F14: 无记录时不再显示「第 1 / 1 页」的空分页栏 */}
        {total > 0 && <nav className="directory-actions" aria-label="小区名单分页"><button disabled={page === 1} onClick={() => { setPage(v => v - 1); setLoading(true); setSelection([]); }}>上一页</button><span>第 {page} / {Math.max(1, Math.ceil(total / 30))} 页</span><button disabled={page * 30 >= total} onClick={() => { setPage(v => v + 1); setLoading(true); setSelection([]); }}>下一页</button></nav>}</>}
    </div>{(detail || auction) && <DirectoryDialog title={detail?.community_name || auction?.name || '查看资料'}
      footer={auction ? <div className="directory-detail-actions">
        <button className="btn btn-primary" disabled={busy || !auctionTarget} onClick={() => void action(`/directory/workflow/auctions/${encodeURIComponent(auction.id)}`, 'POST', { revision: auction.revision, action: 'bind', community_id: auctionTarget }, '已关联到所选小区，该法拍记录移出待关联列表。')}>确认关联</button>
        <button className="btn btn-secondary" disabled={busy} onClick={() => void action(`/directory/workflow/auctions/${encodeURIComponent(auction.id)}`, 'POST', { revision: auction.revision, action: auction.skipped ? 'reopen' : 'skip' }, auction.skipped ? '已重新打开该法拍记录，可重新核对关联。' : '已跳过该法拍记录，勾选「包含已跳过」可找回。')}>{auction.skipped ? '重新处理' : '暂时跳过'}</button>
      </div> : detail && (canExclude || resumeAdmission || (!detail.source_record_id && detail.admission?.revision)) ? <div className="directory-detail-actions">
        {canExclude && <button className="btn directory-exclude-action" disabled={busy} aria-live="polite"
          onClick={armOrExclude}
          title={excludeArmed ? '再点一次确认不收录（3 秒后自动取消）' : '点后需要再确认一次，避免误操作'}>
          {excludeArmed ? '再点一次确认不收录' : '确认不收录'}
        </button>}
        <CatalogReviewAction row={detail} busy={busy} action={(kind, row) => void admissionAction(kind, row)} />
        {resumeAdmission && <button className="btn btn-secondary" disabled={busy} title="恢复后是否收录由透明售房网资料重新判定" onClick={() => void admissionAction('resume')}>恢复自动分类</button>}
      </div> : undefined} onClose={() => { detailVersion.current += 1; setDetail(null); setAuction(null); setAuctionTarget(''); setExcludeArmed(false); }}>
      {error && <p role="alert" className="directory-warning">{error}</p>}
      {auction && <AuctionPanel key={`${auction.id}-${auction.revision}`} row={auction} target={auctionTarget} onTargetChange={setAuctionTarget} />}
      {detail && <><section className="directory-basic-info" aria-label="基本信息">
        <h4>基本信息</h4>
        <dl>
          <div className="directory-info-wide"><dt>小区名称</dt><dd>{detail.community_name}</dd></div>
          <div><dt>区域</dt><dd>{[detail.district, detail.coverage_street].filter(Boolean).join(' · ') || '待补充'}</dd></div>
          <div><dt>{detail.collection_pipeline_version ? '透明售房网用途' : '用途'}</dt><dd>{detail.property_types?.join(' / ') || detail.effective_property_type || [...new Set(detail.sources?.filter(s => s.source === 'tmsf').map(s => s.property_type).filter(Boolean))].join(' / ') || '用途资料缺失'}</dd></div>
          {detail.collection_pipeline_version && <div><dt>处理状态</dt><dd>{pipelineStageLabel(detail)}</dd></div>}
          <div><dt>新房 / 二手房</dt><dd>{marketLabels[detail.market_state || 'unknown'] || marketLabels.unknown}</dd></div>
          <div className="directory-info-wide"><dt>收录地址</dt><dd>{detail.address || <span title="实际地址还没有从来源资料里匹配到，需要人工核对后补全">地址待主体匹配</span>}{addressSourceLabel(detail) && <small className="directory-muted"> · {addressSourceLabel(detail)}</small>}</dd></div>
        </dl>
        {detail.admission_state === 'admitted' && detail.map_status !== 'displayed' && <p className="directory-warning" role="status">地图暂未展示：{mapLabels[detail.map_status || ''] || '待核对'}</p>}
        {detail.exclusion_reason && <p className="directory-warning">{detail.exclusion_reason}</p>}
        {detail.qualification === 'position_type_missing' && catalogCanConfirmUse(detail) && <div className="directory-actions">
          <button className="btn btn-secondary" disabled={busy || !!jobs.use?.running} onClick={() => {
            setUseConfirmOpen(true);
            document.getElementById(`catalog-use-review-${detail.community_id}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
          }}>确认住宅用途</button>
        </div>}
      </section>
        <CatalogTmsfDetails sources={detail.sources} busy={busy} updating={updatingTmsf} collecting={!!jobs.tmsf?.running}
          onUpdate={() => void updateTmsfDetails()} />
        {catalogCanPosition(detail) && detail.position && <PositionPanel key={`${detail.community_id}-${detail.position.revision}`} position={detail.position} busy={busy || !!jobs.amap?.running} address={detail.geographic_address} communityName={detail.community_name} confirm={body => void positionAction(body)} onQuery={detail.collection_pipeline_version || detail.qualification === 'coverage_pending' ? () => void queryDetailPosition() : undefined} />}
        <CatalogUseReviewSection key={detail.community_id} row={detail} busy={busy || !!jobs.use?.running} open={useConfirmOpen}
          onToggle={setUseConfirmOpen} onRecheck={() => void reviewAction('recheck')}
          onConfirm={body => void reviewAction('confirm', body)} />
        <CatalogAuctionRecords coverage={detail.coverage} records={detail.auction_records} />
        <CatalogRentalDetails value={detail.coverage?.rental} />
        <section className="directory-source-section" aria-label="来源资料">
          <div className="directory-source-section-heading"><h4>来源资料</h4></div>
          {notice && <p role="status" className="directory-muted">{notice}</p>}
          {detail.sources?.some(s => s.source !== 'tmsf') ? detail.sources.filter(s => s.source !== 'tmsf').map(s => <DirectorySourceCard key={s.id} item={s} compact>
            {s.source === 'laipai' && s.status === 'matched' && <button className="btn btn-secondary" disabled={busy} title="解除后这条法拍记录回到待关联列表，可重新核对" onClick={() => void unlinkAuctionSource(s.id)}>解除法拍关联</button>}
          </DirectorySourceCard>) : <p className="directory-muted">暂无来源资料。</p>}
        </section>
      </>}
    </DirectoryDialog>}</div>}
    {mergeOpen && <MergeDialog rows={mergeRows} onClose={() => setMergeOpen(false)} onMerged={() => { setSelection([]); changed(); }} />}
  </section>;
}
