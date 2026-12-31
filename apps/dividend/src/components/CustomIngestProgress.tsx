/**
 * CustomIngestProgress — 池外自选股四步采集进度条
 *
 * 顶部轻量条：单股分步状态（股息率/M120/现价/财务/板块）+ 失败重试入口。
 * 无进行中任务且最近一次任务已终结时，仅在存在失败项时保留可重试提示。
 */
'use client';

import { isRefreshActive } from '@/lib/hooks/useRefreshJobs';
import type { RefreshJob } from '@/lib/types';

const STEP_LABELS: Record<string, string> = {
  dividend: '股息率',
  m120: 'M120',
  realtime: '现价',
  financial: '财务',
  board: '板块',
};

const STEP_ORDER = ['dividend', 'm120', 'realtime', 'financial', 'board'] as const;

function StepPips({ steps }: { steps: Record<string, string> }) {
  return (
    <span className="inline-flex items-center gap-1">
      {STEP_ORDER.map(step => {
        const state = steps[step];
        if (state === 'succeeded') return <span key={step} className="text-good">✓</span>;
        if (state === 'failed') return <span key={step} className="text-bad" title={`${STEP_LABELS[step]}失败`}>✗</span>;
        if (state === 'running') return <span key={step} className="text-info animate-pulse">{STEP_LABELS[step]}中…</span>;
        return <span key={step} className="text-ink-soft/40">·</span>;
      })}
    </span>
  );
}

export function CustomIngestProgress({ job, onRetry }: {
  job?: RefreshJob | null;
  /** 失败重试：交给父组件走 refresh 接口 + useRefreshJobs 轮询 */
  onRetry: (codes: string[]) => void;
}) {
  if (!job) return null;
  const active = isRefreshActive(job);
  const codes = Object.keys(job.steps || {});
  const failedCodes = (job.failed_codes || []);
  const currentCode = codes.find(code => {
    const steps = job.steps?.[code] || {};
    return STEP_ORDER.some(step => steps[step] === 'running');
  }) || codes[job.processed] || codes[0];

  return (
    <div role="status" aria-live="polite" className="mb-3 rounded-md border border-rule bg-paper-tint px-3 py-2 text-xs text-ink-muted">
      <p className={active ? 'text-info' : job.status === 'succeeded' ? 'text-good' : job.status === 'partial_failed' ? 'text-amber-600' : 'text-bad'}>
        自选股采集 · {active ? `采集中 ${job.processed + 1}/${job.total}` : job.status === 'succeeded' ? '全部完成' : job.status === 'partial_failed' ? '部分失败' : '已中断，可重试'}
      </p>
      {active && currentCode && (
        <p className="mt-0.5">
          <span className="font-mono text-ink">{currentCode}</span>
          <span className="ml-2">
            <StepPips steps={job.steps?.[currentCode] || {}} />
          </span>
        </p>
      )}
      {!active && job.error && <p className="mt-1 text-bad break-words">{job.error}</p>}
      {!active && failedCodes.length > 0 && (
        <p className="mt-1 flex items-center gap-2 flex-wrap">
          <span className="text-bad">失败 {failedCodes.length} 只（{failedCodes.join('、')}）</span>
          <button type="button" className="text-info underline" onClick={() => onRetry(failedCodes)}>
            重试补采
          </button>
        </p>
      )}
    </div>
  );
}
