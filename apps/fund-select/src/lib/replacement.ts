/**
 * 换基周检（/funds/replacement）只读取数。
 *
 * - fetch 必须写全路径 /funds/api/...（原生 fetch 不吃 basePath）
 * - 只读展示：计分仍在服务端定时任务 weekly_fund_replacement_check，
 *   本模块不触发任何计算/刷新，口径与后端 evaluate() 一致
 *   （落后 = 近3月同类排名分位 > 66.7% 且 3月跑输基准）
 */
import { getJson } from './api';

const BASE = '/funds/api/funds';

export type ReplacementStatus = 'normal' | 'watch' | 'consider_replace' | 'preview' | 'unavailable';

export interface ReplacementFundRow {
  code: string;
  name: string;
  status: ReplacementStatus;
  streak: number;
  new_candidate: boolean;
  episode_flagged: boolean;
  rank: number | null;
  rank_total: number | null;
  rank_pct: number | null;
  fund_3m_pct: number | null;
  benchmark_3m_pct: number | null;
  gap_3m_pp: number | null;
  fund_6m_pct: number | null;
  benchmark_6m_pct: number | null;
  gap_6m_pp: number | null;
  nav_date: string | null;
  reason: string | null;
}

export interface ReplacementTrendPoint {
  week: string;
  status: ReplacementStatus;
  streak: number;
  gap_3m_pp: number | null;
  /** 方案 B 回填点：东财排名+官方基准自算口径，仅展示不参与判定 */
  backfill: boolean;
}

export interface LongTermStat {
  /** 长窗口（选基口径）收益与雪球同类排名分位，仅展示参考 */
  ret_1y: number | null;
  rank_1y_pct: number | null;
  ret_3y: number | null;
  rank_3y_pct: number | null;
  rank_as_of: string | null;
  ret_as_of: string | null;
}

export interface ReplacementFund {
  code: string;
  name: string;
  current: ReplacementFundRow;
  trend: ReplacementTrendPoint[];
  long_term: LongTermStat;
}

export interface ReplacementWeekly {
  week: string;
  preview: boolean;
  run_id: string | null;
  started_at: string | null;
  total: number;
  failed: number;
  new_candidates: number;
  funds: ReplacementFund[];
  history_weeks: string[];
}

export interface StockScreenRow {
  code: string;
  name: string;
  sharpe: number | null;
  mr_ret_3m: number | null;
  mr_ret_6m: number | null;
}

export async function fetchReplacementWeekly(signal?: AbortSignal): Promise<ReplacementWeekly> {
  return getJson<ReplacementWeekly>(`${BASE}/replacement/weekly`, signal);
}

/** 候选参考：三分法股基名单（curated），前端按 sharpe 降序取前 N（非观察名单的由页面过滤） */
export async function fetchStockCandidates(signal?: AbortSignal): Promise<StockScreenRow[]> {
  const body = await getJson<{ funds?: StockScreenRow[] }>(
    `${BASE}/stock/screen?source=curated&limit=200`,
    signal,
  );
  return body.funds ?? [];
}

export const STATUS_LABEL: Record<ReplacementStatus, string> = {
  normal: '正常',
  watch: '落后',
  consider_replace: '考虑换出',
  preview: '预览',
  unavailable: '无数据',
};
