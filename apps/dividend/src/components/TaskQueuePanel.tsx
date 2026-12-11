/**
 * 统一任务队列弹框：基本面评级 + 挡位估值两类任务合并在一个面板里。
 * 只展示正在分析与排队中的任务；每行带类型徽章，能看出现在跑的是哪类、
 * 其余任务因排在后面而等待。顺序和取消结果以服务端快照为准；关闭弹框只停本地计时。
 */
'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { Modal } from './shared-ui/Modal';
import { formatElapsedSince } from '@/lib/quality';
import { executorApi, type AnalysisExecutorState } from '@/lib/api';

const buttonClass = 'rounded border border-rule-strong px-2 py-1 text-xs text-ink hover:border-accent disabled:opacity-40';

/**
 * 错误摘要：压成一行。
 *
 * 后端原文可能很长（如「run xxx 超过 3600s 未完成（最后状态 running）」），
 * 直接渲染会把弹框撑高；这里只显示摘要，全文留在 title 提示里。
 */
export function summarizeQueueError(error: string | null | undefined, maxLength = 36): string {
  if (!error) return '';
  const flat = error.replace(/\s+/g, ' ').trim();
  if (!flat) return '';
  return flat.length > maxLength ? `${flat.slice(0, maxLength)}…` : flat;
}

/** 队列面板行的最小结构（Quality/Valuation 行都满足） */
export interface QueueRowData {
  code: string;
  itemId: string | null;
  name: string | null;
  state: string;
  /** 执行通道：hermes（默认）/ queue（52 队列），受理时定格 */
  executor?: string | null;
  error: string | null;
  startedAt: string | null;
  /** 52 真正领取时刻；null = 已派发但 52 尚未领取 */
  claimedAt?: string | null;
  position: number | null;
}

export interface QueuePanelView {
  rows: QueueRowData[];
  runningCount: number;
  queuedCount: number;
}

/** 一类任务在统一队列里的一节：自己的数据源与取消/调序接口 */
export interface TaskQueueSection {
  /** 行首徽章文案（评级 / 估值） */
  label: string;
  view: QueuePanelView;
  onCancel: (itemId: string) => Promise<string>;
  onMove: (itemId: string, action: 'front' | 'up' | 'down') => Promise<string>;
}

export interface TaskQueuePanelProps {
  sections: TaskQueueSection[];
}

export function TaskQueuePanel({ sections }: TaskQueuePanelProps) {
  const [isOpen, setIsOpen] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const busyIds = useRef(new Set<string>());
  const [inflight, setInflight] = useState<ReadonlySet<string>>(new Set());
  const [actionError, setActionError] = useState('');
  const runningCount = useMemo(() => sections.reduce((sum, s) => sum + s.view.runningCount, 0), [sections]);
  const queuedCount = useMemo(() => sections.reduce((sum, s) => sum + s.view.queuedCount, 0), [sections]);
  // 各节的排队计数：排队按钮的「已在队尾」判定按本节位次算
  const queuedCountByLabel = useMemo(
    () => Object.fromEntries(sections.map(s => [s.label, s.view.queuedCount])) as Record<string, number>,
    [sections],
  );
  const active = runningCount > 0;
  useEffect(() => {
    if (!active || !isOpen) return;
    setNowMs(Date.now());
    const timer = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [active, isOpen]);

  // 执行通道开关（hermes | queue）：打开面板时拉取一次，切换即时生效（只影响新任务）
  const [executor, setExecutor] = useState<AnalysisExecutorState | null>(null);
  const [switching, setSwitching] = useState(false);
  useEffect(() => {
    if (!isOpen) return;
    let alive = true;
    executorApi.get().then(state => { if (alive) setExecutor(state); }).catch(() => {});
    return () => { alive = false; };
  }, [isOpen]);

  async function switchExecutor(next: 'hermes' | 'queue') {
    if (!executor || executor.executor === next || switching) return;
    setSwitching(true);
    setActionError('');
    try {
      setExecutor(await executorApi.set(next));
    } catch {
      setActionError('通道切换失败，请稍后重试');
    } finally {
      setSwitching(false);
    }
  }

  function markBusy(itemId: string, busy: boolean) {
    if (busy) busyIds.current.add(itemId);
    else busyIds.current.delete(itemId);
    setInflight(new Set(busyIds.current));
  }

  async function run(itemId: string, work: () => Promise<string>) {
    if (!itemId || busyIds.current.has(itemId)) return;
    markBusy(itemId, true);
    setActionError('');
    try {
      const message = await work();
      if (message) setActionError(message);
    } finally {
      markBusy(itemId, false);
    }
  }

  return (
    <>
      <button
        type="button"
        className="rounded border border-rule-strong px-3 py-2 text-sm text-ink hover:border-accent disabled:opacity-40 inline-flex flex-wrap items-center gap-x-2"
        aria-haspopup="dialog"
        aria-expanded={isOpen}
        onClick={() => setIsOpen(true)}
      >
        任务队列
        <span className="text-xs text-ink-muted">运行 {runningCount} · 排队 {queuedCount}</span>
      </button>
      <Modal isOpen={isOpen} onClose={() => setIsOpen(false)} title="任务队列" size="md">
        <div className="rounded-xl border border-rule bg-paper-card p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-xs text-ink-muted">运行 {runningCount} · 排队 {queuedCount}</p>
            <ExecutorSwitch state={executor} busy={switching} onSwitch={switchExecutor} />
          </div>
          {actionError && <p role="alert" className="mt-2 text-xs text-red-700">{actionError}</p>}
          {runningCount === 0 && queuedCount === 0 && (
            <p className="mt-2 text-xs text-ink-muted">暂无进行中的任务</p>
          )}
          {sections.map(section => {
            const running = section.view.rows.filter(row => row.state === 'running' || row.state === 'cancelling');
            const queued = section.view.rows.filter(row => row.state === 'queued');
            if (running.length === 0 && queued.length === 0) return null;
            return (
              <section key={section.label} className="mt-3">
                <h3 className="text-sm font-medium text-ink">{section.label}</h3>
                {running.length > 0 && (
                  <ul className="mt-1 space-y-2">
                    {running.map(row => {
                      const cancelling = row.state === 'cancelling' || inflight.has(row.itemId || '');
                      return (
                        <li key={row.itemId || row.code} className="flex flex-wrap items-center gap-2 text-sm">
                          <TypeBadge label={section.label} state={row.state} executor={row.executor} claimed={!!row.claimedAt} />
                          <span className="font-medium text-ink">{row.name || row.code}</span>
                          <span className="text-xs text-ink-muted">{row.code}</span>
                          {row.executor === 'queue' && !row.claimedAt
                            ? <span className="text-xs text-ink-muted">等待 52 领取…</span>
                            : <span className="text-xs text-ink-muted">已分析 {formatElapsedSince(row.executor === 'queue' ? row.claimedAt ?? null : row.startedAt, nowMs)}</span>}
                          <button
                            type="button"
                            className={buttonClass}
                            disabled={!row.itemId || cancelling}
                            onClick={() => row.itemId && void run(row.itemId, () => section.onCancel(row.itemId!))}
                          >
                            {cancelling ? '取消中…' : '取消'}
                          </button>
                          {row.error && <QueueErrorLine error={row.error} />}
                        </li>
                      );
                    })}
                  </ul>
                )}
                {queued.length > 0 && (
                  <ul className="mt-1 space-y-2">
                    {queued.map(row => (
                      <QueueRow
                        key={row.itemId || row.code}
                        row={row}
                        typeLabel={section.label}
                        queuedCount={queuedCountByLabel[section.label] ?? queued.length}
                        busy={inflight.has(row.itemId || '')}
                        onMove={action => row.itemId && void run(row.itemId, () => section.onMove(row.itemId!, action))}
                        onCancel={() => row.itemId && void run(row.itemId, () => section.onCancel(row.itemId!))}
                      />
                    ))}
                  </ul>
                )}
              </section>
            );
          })}
        </div>
      </Modal>
    </>
  );
}

/** 行首类型徽章：评级 / 估值；运行中的任务补「正在分析」前缀 */
function TypeBadge({ label, state, executor, claimed }: { label: string; state: string; executor?: string | null; claimed?: boolean }) {
  const running = state === 'running' || state === 'cancelling';
  const onQueue = executor === 'queue';
  const stateText = running
    ? (onQueue ? (claimed ? `${label}·52 执行中` : `${label}·52 排队中`) : `${label}·正在分析`)
    : (onQueue ? `${label}·52 队列排队` : `${label}·排队`);
  return (
    <span
      className={`rounded px-1.5 py-0.5 text-xs ${onQueue ? 'bg-info-tint text-ink-strong' : running ? 'bg-paper-deep text-accent-deep font-medium' : 'bg-paper-tint text-ink-muted'}`}
    >
      {stateText}
    </span>
  );
}

/** 通道两段切换：不可用通道置灰，悬停说明原因 */
function ExecutorSwitch({ state, busy, onSwitch }: {
  state: AnalysisExecutorState | null;
  busy: boolean;
  onSwitch: (next: 'hermes' | 'queue') => void;
}) {
  if (!state) return null;
  const option = (value: 'hermes' | 'queue', label: string) => {
    const current = state.executor === value;
    const disabled = busy || current || (value === 'queue' && !state.queue_available);
    const title = value === 'queue' && !state.queue_available
      ? `52 队列不可用：${state.queue_unavailable_reason}`
      : undefined;
    return (
      <button
        type="button"
        disabled={disabled}
        title={title}
        aria-pressed={current}
        onClick={() => onSwitch(value)}
        className={`rounded border px-2 py-1 text-xs ${current ? 'border-accent bg-paper-deep text-accent-deep font-medium' : 'border-rule-strong text-ink hover:border-accent'} disabled:opacity-40`}
      >
        {label}
      </button>
    );
  };
  return (
    <div className="flex items-center gap-1" role="group" aria-label="分析执行通道">
      <span className="text-xs text-ink-muted">执行通道</span>
      {option('hermes', '本机 Hermes')}
      {option('queue', '52 队列')}
    </div>
  );
}

/**
 * 队列行的失败原因：默认一行摘要（截断、不撑宽面板），点击展开全文。
 *
 * 折叠态是 flex 子项，必须带 min-w-0，否则 truncate 失效、长原文会把
 * 弹框拉宽；展开态用 whitespace-pre-wrap break-words 换行展示全文，
 * 并提供一键复制（贴日志排查用）。全文始终在 title 里兜底。
 */
function QueueErrorLine({ error }: { error: string }) {
  const [expanded, setExpanded] = useState(false);
  const summary = summarizeQueueError(error);
  return (
    <span className="block w-full min-w-0 text-xs text-red-700">
      <button
        type="button"
        className={`flex w-full min-w-0 items-baseline gap-1 text-left ${expanded ? '' : 'truncate'}`}
        title={expanded ? '点击收起' : `${error}（点击展开/收起）`}
        aria-expanded={expanded}
        onClick={() => setExpanded(v => !v)}
      >
        <span className="shrink-0">⚠ 失败原因{expanded ? '（点此收起）' : ''}：</span>
        <span className={expanded ? 'whitespace-pre-wrap break-words min-w-0' : 'truncate min-w-0'}>
          {summary}
        </span>
      </button>
      {expanded && (
        <button
          type="button"
          className="ml-1 text-info underline"
          onClick={() => void navigator.clipboard?.writeText(error)}
        >
          复制全文
        </button>
      )}
    </span>
  );
}

function QueueRow({ row, typeLabel, queuedCount, busy, onMove, onCancel }: {  row: QueueRowData;
  typeLabel: string;
  queuedCount: number;
  busy: boolean;
  onMove: (action: 'front' | 'up' | 'down') => void;
  onCancel: () => void;
}) {
  const atFront = row.position === 1;
  const atBack = row.position === queuedCount;
  return (
    <li className="flex flex-wrap items-center gap-2 text-sm">
      <TypeBadge label={typeLabel} state={row.state} />
      <span className="font-medium text-ink">{row.name || row.code}</span>
      <span className="text-xs text-ink-muted">{row.code}</span>
      <span className="text-xs text-ink-muted">第 {row.position ?? '—'} 位</span>
      <button type="button" className={buttonClass} disabled={!row.itemId || atFront || busy} onClick={() => onMove('front')}>置顶</button>
      <button type="button" className={buttonClass} disabled={!row.itemId || atFront || busy} onClick={() => onMove('up')}>上移</button>
      <button type="button" className={buttonClass} disabled={!row.itemId || atBack || busy} onClick={() => onMove('down')}>下移</button>
      <button type="button" className={buttonClass} disabled={!row.itemId || busy} onClick={onCancel}>取消</button>
    </li>
  );
}
