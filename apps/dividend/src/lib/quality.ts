/**
 * 基本面评级（Hermes 五维评分）类型与工具
 * 评分契约源：skills 仓库 finance-macro/basic-quality-rating（v3 起允许「未评级」null）；
 * 后端侧契约摘要见 .trellis/spec/backend/dividend-select/backend/quality-rating-contract.md
 */
import type { RefreshJob } from './types';

export const QUALITY_DIMENSION_ORDER = ['business', 'moat', 'industry', 'management', 'financial'] as const;
export type QualityDimensionKey = (typeof QUALITY_DIMENSION_ORDER)[number];

export const QUALITY_DIMENSION_LABELS: Record<QualityDimensionKey, string> = {
  business: '业务模式',
  moat: '护城河',
  industry: '行业前景',
  management: '管理层',
  financial: '财务质量',
};

export interface QualityScore {
  /** 实际执行的 skill 版本；历史结果可能未记录 */
  skill_version?: string | null;
  code: string;
  name: string;
  /** 1-5 整数；证据不足的维度为 null（金融股 financial 维必然 null） */
  dimensions: Record<QualityDimensionKey, number | null>;
  /** 五维齐全才有值；任一维 null 时与 stars、boundary 一起为 null（未评级） */
  weighted_score: number | null;
  stars: number | null;
  boundary: string | null;
  summary: string;
  risks: string[];
  watch_points: string[];
  report_md: string;
  scored_at: string;
  data_date: string;
  /** 后端实测的单股 Hermes 提交与轮询耗时；旧结果未记录 */
  analysis_duration_seconds?: number | null;
  /** 本次评级的 Hermes run id（session_id 同值）；旧结果可能缺失 */
  run_id?: string | null;
}

export type QualityJob = RefreshJob & { kind: 'quality'; per_code?: QualityPerCodeMap; cancelled?: number };

export type QualityMoveAction = 'front' | 'up' | 'down';

export interface QualityQueueSnapshot {
  per_code: QualityPerCodeMap;
  running_count: number;
  queued_count: number;
}

export function formatAnalysisDuration(seconds: QualityScore['analysis_duration_seconds']): string {
  if (seconds == null || !Number.isFinite(seconds) || seconds < 0) return '未记录';
  const total = Math.round(seconds);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const remainder = total % 60;
  if (hours > 0) return `${hours}小时${minutes}分${remainder}秒`;
  if (minutes > 0) return `${minutes}分${remainder}秒`;
  return `${remainder}秒`;
}

/** 逐股实时状态（后端内存态，服务重启清空；completed 且未落盘视为失败） */
export type QualityPerCodeState = 'queued' | 'running' | 'cancelling' | 'completed' | 'failed' | 'cancelled';
export interface QualityPerCodeStatus {
  state: QualityPerCodeState;
  error: string | null;
  updated_at: string;
  /** 受理时快照的股票名称（旧后端可能缺省） */
  name?: string | null;
  /** 生命周期时间戳：受理 / 实际开始执行 / 结束（排队不计入分析时长） */
  queued_at?: string | null;
  started_at?: string | null;
  /** 52 真正领取时刻；null = 已派发但 52 尚未领取 */
  claimed_at?: string | null;
  finished_at?: string | null;
  /** 这一次分析的身份；调序和取消都认它，不认股票代码 */
  item_id?: string | null;
  /** 服务端等待序号，从 1 开始；前端不再按 queued_at 重排 */
  position?: number | null;
  /** 本次分析的 Hermes run id（session_id 同值）；失败时用于下载失败那次的会话记录 */
  run_id?: string | null;
  /** 执行通道（2026-12-09 开关）：hermes | queue；旧后端缺省视为 hermes */
  executor?: string | null;
}
export type QualityPerCodeMap = Record<string, QualityPerCodeStatus>;

/** 是否处于排队或运行中（重复提交禁用、计时进行中的判定） */
export function isQualityPending(status?: QualityPerCodeStatus | null): boolean {
  return status?.state === 'queued' || status?.state === 'running' || status?.state === 'cancelling';
}

/** 队列面板行：只含正在分析与排队，排队顺序用服务端 position */
export interface QualityQueueRow {
  code: string;
  itemId: string | null;
  name: string | null;
  state: QualityPerCodeState;
  executor: string;
  error: string | null;
  queuedAt: string | null;
  startedAt: string | null;
  claimedAt: string | null;
  finishedAt: string | null;
  position: number | null;
}

export interface QualityQueueView {
  rows: QualityQueueRow[];
  runningCount: number;
  queuedCount: number;
}

export function buildQualityQueue(perCode: QualityPerCodeMap): QualityQueueView {
  const running: QualityQueueRow[] = [];
  const queued: QualityQueueRow[] = [];
  for (const [code, item] of Object.entries(perCode)) {
    const row: QualityQueueRow = {
      code,
      itemId: item.item_id ?? null,
      name: item.name ?? null,
      state: item.state,
      executor: item.executor ?? 'hermes',
      error: item.error,
      queuedAt: item.queued_at ?? null,
      startedAt: item.started_at ?? null,
      claimedAt: item.claimed_at ?? null,
      finishedAt: item.finished_at ?? null,
      position: item.position ?? null,
    };
    // 52 通道已派发但未领取（claimedAt 为空）按排队展示，避免「全在执行中」的误导
    const unclaimedQueue = item.executor === 'queue' && !item.claimed_at && item.state === 'running';
    if (item.state === 'cancelling' || (item.state === 'running' && !unclaimedQueue)) running.push(row);
    else if (item.state === 'queued' || unclaimedQueue) queued.push(row);
  }
  queued.sort((a, b) => (a.position ?? Number.MAX_SAFE_INTEGER) - (b.position ?? Number.MAX_SAFE_INTEGER));
  return { rows: [...running, ...queued], runningCount: running.length, queuedCount: queued.length };
}

/** 运行中股票的实时已分析时长（从后端 started_at 起算）；缺失显示未记录 */
export function formatElapsedSince(startedAt: string | null, nowMs: number): string {
  if (!startedAt) return '未记录';
  const start = new Date(startedAt).getTime();
  if (!Number.isFinite(start)) return '未记录';
  const seconds = Math.max(0, Math.floor((nowMs - start) / 1000));
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return minutes > 0 ? `${minutes}分${rest}秒` : `${rest}秒`;
}

/** 已结束项的定格时长（开始到结束）；缺时间戳显示未记录 */
export function formatElapsedSpan(startedAt: string | null, finishedAt: string | null): string {
  if (!startedAt || !finishedAt) return '未记录';
  const start = new Date(startedAt).getTime();
  const end = new Date(finishedAt).getTime();
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return '未记录';
  const seconds = Math.floor((end - start) / 1000);
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return minutes > 0 ? `${minutes}分${rest}秒` : `${rest}秒`;
}

export interface QualityScoresResponse {
  current_skill_version?: string | null;
  total: number;
  scores: Record<string, QualityScore>;
  per_code?: QualityPerCodeMap;
  hermes_configured: boolean;
}

/** 加权总分 → 星级（与 SKILL.md / 后端 _stars_for 逐字一致） */
export function starsFor(score: number): number {
  if (score >= 4.5) return 5;
  if (score >= 4.0) return 4;
  if (score >= 3.0) return 3;
  if (score >= 2.0) return 2;
  return 1;
}

/** 星级徽章样式：5-4 星绿、3 星琥珀、2-1 星红（纸感 UI 用文字色而非底色） */
export function starBadgeClass(stars: number): string {
  if (stars >= 4) return 'text-emerald-700';
  if (stars === 3) return 'text-amber-700';
  return 'text-red-700';
}

/** job 是否仍在进行中（需继续轮询） */
export function qualityJobActive(job: Pick<QualityJob, 'status'>): boolean {
  return job.status === 'queued' || job.status === 'running';
}

/** job 终态的用户提示文案 */
export function qualityFinishMessage(job: QualityJob): string {
  if (job.status === 'succeeded') {
    const cancelled = job.cancelled ? `，取消 ${job.cancelled} 只` : '';
    return `评级完成：成功 ${job.succeeded} 只${cancelled}`;
  }
  if (job.status === 'partial_failed') {
    return `评级完成：成功 ${job.succeeded} 只，失败 ${job.failed} 只（${job.failed_codes.join('、')}），可重试失败项`;
  }
  return `评级失败：${job.error || job.message || '请稍后重试'}`;
}
