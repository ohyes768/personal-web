import type { RefreshJob, RefreshKind } from './types';
/**
 * 股息率模块 API 封装
 * 所有股息率相关 API 调用必须通过此文件
 */
import { directClient, downloadFile, saveBlob } from './api-client';
import type { ScreeningConditions, ScreeningResponse, BatchFavoriteResponse, StockScreeningResponse, ScreeningStatusesResponse } from './screening';
import type { FavoritesResponse } from './watchlist';
import type { QualityJob, QualityMoveAction, QualityQueueSnapshot, QualityScoresResponse } from './quality';
import type {
  ValuationJob,
  ValuationMoveAction,
  ValuationQueueSnapshot,
  ValuationStatusResponse,
} from './valuation';
import type {
  DividendListResponse,
  DividendDetailResponse,
  DividendQueryParams,
  DividendStatusResponse,
  M120ListResponse,
  PriceListResponse,
  RealtimePriceRequest,
  RealtimePriceResponse,
  RefreshDividendResponse,
  IndexRefreshItem,
  StockInfoRequest,
  StockInfoResponse,
  BoardInfoResponse,
  BoardInfoRequest,
  AuxDataStatus,
  StatsResponse,
  SchedulerJob,
  SchedulerJobRun,
  SchedulerTriggerResponse,
  MarketSearchResponse,
  CustomStocksListResponse,
  CustomStocksAddResponse,
  CustomStockDeleteResponse,
} from './types';

export const dividendApi = {
  screenStocks: (conditions: ScreeningConditions) =>
    directClient.post<ScreeningResponse>('/api/dividend/stocks/screen', conditions),
  /** 单股筛选复核：状态 + 原因 + 逐条条件判定（基本面资料阅读页用） */
  getStockScreening: (code: string, conditions: ScreeningConditions) =>
    directClient.get<StockScreeningResponse>(
      `/api/dividend/stocks/${encodeURIComponent(code)}/screening`,
      { ...conditions },
    ),
  /** 批量筛选状态：全池每股只回 code + status（阅读页下拉列表标注用） */
  getScreeningStatuses: (conditions: ScreeningConditions) =>
    directClient.get<ScreeningStatusesResponse>('/api/dividend/stocks/screen/statuses', { ...conditions }),
  addFavoritesBatch: (codes: string[]) =>
    directClient.post<BatchFavoriteResponse>('/api/dividend/favorites/batch', { codes }),
  /** 提交五维基本面评级（异步 job；Hermes 未配置返回 503） */
  analyzeQuality: (codes: string[]) =>
    directClient.post<QualityJob>('/api/dividend/quality/analyze', { codes }),
  /** 查询评级任务进度 */
  getQualityJob: (jobId: string) =>
    directClient.get<QualityJob>(`/api/dividend/quality/jobs/${jobId}`),
  /** 获取全部已落盘评级 */
  getQualityScores: () =>
    directClient.get<QualityScoresResponse>('/api/dividend/quality'),
  /** 取消这一次分析。重复取消由服务端幂等处理。 */
  cancelQualityItem: (itemId: string) =>
    directClient.post<QualityQueueSnapshot>(`/api/dividend/quality/queue/${encodeURIComponent(itemId)}/cancel`, {}),
  /** 调整等待顺序。冲突时响应体带有服务端快照。 */
  moveQualityItem: (itemId: string, action: QualityMoveAction) =>
    directClient.post<QualityQueueSnapshot>(`/api/dividend/quality/queue/${encodeURIComponent(itemId)}/move`, { action }),
  /** 提交四档位估值（异步 job；Hermes 未配置返回 503） */
  analyzeValuation: (codes: string[]) =>
    directClient.post<ValuationJob>('/api/dividend/valuation/analyze', { codes }),
  /** 查询估值任务进度 */
  getValuationJob: (jobId: string) =>
    directClient.get<ValuationJob>(`/api/dividend/valuation/jobs/${jobId}`),
  /** 取消这一次估值。等待项立即移出；运行项等 Hermes 确认停止。重复取消幂等。 */
  cancelValuationItem: (itemId: string) =>
    directClient.post<ValuationQueueSnapshot>(`/api/dividend/valuation/queue/${encodeURIComponent(itemId)}/cancel`, {}),
  /** 调整估值等待顺序。冲突时响应体带有服务端快照。 */
  moveValuationItem: (itemId: string, action: ValuationMoveAction) =>
    directClient.post<ValuationQueueSnapshot>(`/api/dividend/valuation/queue/${encodeURIComponent(itemId)}/move`, { action }),
  /** 获取全部已落盘估值报告 + 逐股实时状态 */
  getValuationStatus: () =>
    directClient.get<ValuationStatusResponse>('/api/dividend/valuation'),
  /** 将 ready 报告的四条价格线写入该股档位；陈旧报告 409，非 ready 400 */
  applyValuationReport: (code: string, evaluatedAt: string) =>
    directClient.post<FavoritesResponse>(`/api/dividend/valuation/${code}/apply`, { evaluated_at: evaluatedAt }),
  // 档位监控的启停（enabled）走档位设置弹框的整份配置保存（updateAlertConfig），
  // 行内不再有独立的暂停/恢复入口（2026-11-13）。
  /** 下载估值 run 的 Hermes 会话记录（markdown 文件），用于排查慢跑 */
  downloadValuationSession: async (runId: string) => {
    const blob = await downloadFile(`/api/dividend/valuation/runs/${encodeURIComponent(runId)}/session`);
    saveBlob(blob, `hermes-${runId}-session.md`);
  },
  /** 下载评级 run 的 Hermes 会话记录（markdown 文件），用于排查慢跑 */
  downloadQualitySession: async (runId: string) => {
    const blob = await downloadFile(`/api/dividend/quality/runs/${encodeURIComponent(runId)}/session`);
    saveBlob(blob, `hermes-${runId}-session.md`);
  },
  /**
   * 获取股票列表
   */
  getStocks: (params?: DividendQueryParams) =>
    directClient.get<DividendListResponse>('/api/dividend/stocks', params),

  /**
   * 获取股息率统计信息（含全量股票数 total_stocks、各分桶计数）
   */
  getStats: () =>
    directClient.get<StatsResponse>('/api/dividend/stats'),

  /**
   * 获取股票详情
   */
  getStockDetail: (code: string) =>
    directClient.get<DividendDetailResponse>(`/api/dividend/stocks/${code}`),

  /**
   * 获取 M120 数据
   */
  getM120Data: (params?: { min_yield?: number; sort_by?: string; sort_order?: string }) =>
    directClient.get<M120ListResponse>('/api/dividend/m120', params),

  /**
   * 获取现价（独立于 M120，档位监控用）
   */
  getPrices: (codes?: string[]) =>
    directClient.get<PriceListResponse>(
      '/api/dividend/prices',
      codes && codes.length > 0 ? { codes: codes.join(',') } : undefined
    ),

  /**
   * 获取 M120 数据状态
   */
  getM120Status: (params?: { min_yield?: number }) =>
    directClient.get<{ needs_update: boolean; last_updated: string | null; file_exists: boolean; missing_count: number; missing_codes: string[] }>('/api/dividend/m120/status', params),

  /**
   * 获取股息率数据状态
   */
  getDividendStatus: () =>
    directClient.get<DividendStatusResponse>('/api/dividend/dividend/status'),

  /**
   * 获取申万行业数据状态
   */
  getSwIndustryStatus: () =>
    directClient.get<AuxDataStatus>('/api/dividend/sw-industry/status'),

  /**
   * 获取股东户数数据状态
   */
  getShareholderStatus: () =>
    directClient.get<AuxDataStatus>('/api/dividend/shareholder/status'),

  /**
   * 获取个股板块映射数据状态
   */
  getBoardStatus: () =>
    directClient.get<AuxDataStatus>('/api/dividend/board/status'),

  /**
   * 获取实时收盘价和偏离度
   */
  getRealtimePrice: (data: RealtimePriceRequest) =>
    directClient.post<RealtimePriceResponse>('/api/dividend/realtime-price', data),

  /**
   * 批量获取股票行业/概念信息
   */
  getStocksInfo: (data: StockInfoRequest) =>
    directClient.post<StockInfoResponse>('/api/dividend/stocks/info', data),

  /**
   * 获取股票板块信息（概念板块/行业板块）
   */
  getBoardInfo: (params: BoardInfoRequest) =>
    directClient.get<BoardInfoResponse>('/api/dividend/board', params),

  /**
   * 获取股票 PE/PB 数据
   */
  getPEData: (params: { codes?: string; code?: string }) =>
    directClient.get<{ items: Array<{ code: string; pe: number | null; pb: number | null }>; total: number }>('/api/dividend/pe', params),

  /**
   * 获取财务指标数据状态
   */
  getFinancialStatus: () =>
    directClient.get<AuxDataStatus>('/api/dividend/financial/status'),

  /**
   * 获取收藏列表
   */
  getFavorites: () =>
    directClient.get<FavoritesResponse>('/api/dividend/favorites'),

  /**
   * 添加一只股票到收藏
   */
  addFavorite: (code: string) =>
    directClient.post<FavoritesResponse>(`/api/dividend/favorites/${code}`),

  /**
   * 从收藏中移除
   */
  removeFavorite: (code: string) =>
    directClient.delete<FavoritesResponse>(`/api/dividend/favorites/${code}`),
};

/**
 * 数据更新 API
 */
/** 分析执行通道开关（2026-12-09）：hermes = 本机 Hermes；queue = 52 队列 */
export interface AnalysisExecutorState {
  executor: 'hermes' | 'queue';
  queue_available: boolean;
  queue_unavailable_reason: string;
}

export const executorApi = {
  get: () =>
    directClient.get<AnalysisExecutorState>('/api/dividend/analysis-executor'),
  set: (executor: 'hermes' | 'queue') =>
    directClient.put<AnalysisExecutorState>('/api/dividend/analysis-executor', { executor }),
};

export const dividendUpdateApi = {
  getRefreshJob: (id: string) => directClient.get<RefreshJob>(`/api/dividend/refresh/jobs/${id}`),
  getLatestRefreshJob: (kind: RefreshKind) => directClient.get<RefreshJob | null>(`/api/dividend/refresh/jobs?kind=${kind}`),
  /**
   * 更新股息率核心数据
   * 从红利指数获取股票列表，调用 akshare 计算股息率
   */
  refreshDividend: () =>
    directClient.post<RefreshDividendResponse>('/api/dividend/dividend/refresh', { min_dividend: 10 }),

  /**
   * 单指数刷新持仓 CSV（只刷持仓，不算股息率）
   * 用于"全量刷新后某指数失败 → 点徽章单独重试"场景
   */
  refreshIndexHoldings: (code: string) =>
    directClient.post<IndexRefreshItem>('/api/dividend/dividend/index-holdings/refresh', { code }),

  /**
   * 更新 M120 数据（每周一次）
   * 获取指定股票的 120 日均线数据
   */
  refreshM120: (codes?: string[]) =>
    directClient.post<RefreshJob>(
      '/api/dividend/m120/refresh',
      codes ? { codes } : undefined
    ),

  /**
   * 更新实时价格（每日一次）
   * 使用 comrms 批量接口获取指定股票的实时价格
   */
  refreshRealtimePrice: (codes?: string[]) =>
    directClient.post<{ success: boolean; message: string; count?: number }>(
      '/api/dividend/realtime/refresh',
      codes ? { codes } : undefined
    ),

  /**
   * 更新财务指标数据
   */
  refreshFinancial: (codes?: string[], force = false) =>
    directClient.post<RefreshJob>(
      `/api/dividend/financial/refresh${force ? '?force=true' : ''}`,
      codes ? { codes } : undefined
    ),

  /**
   * 更新申万行业数据
   */
  refreshSwIndustry: (force = false) =>
    directClient.post<{ success: boolean; message: string; count: number; quarter: string }>(
      `/api/dividend/sw-industry/refresh${force ? '?force=true' : ''}`, {}
    ),

  /**
   * 更新股东户数数据
   */
  refreshShareholder: (force = false) =>
    directClient.post<{ success: boolean; message: string; count: number; quarter: string }>(
      `/api/dividend/shareholder/refresh${force ? '?force=true' : ''}`, {}
    ),

  /**
   * 更新个股板块映射数据
   * @param codes 可选股票代码列表；不传=全量刷新，传=增量补缺
   * @param force 是否强制刷新（忽略 90 天节流，仅全量模式生效）
   */
  refreshBoardMapping: (codes?: string[], force = false) =>
    directClient.post<{ success: boolean; message: string; mode?: string }>(
      `/api/dividend/board/refresh${force ? '?force=true' : ''}`,
      codes ? { codes } : undefined
    ),
};

/**
 * 池外自选股（沪深主板）API
 */
export const customStocksApi = {
  /** 全 A 股本地快照联想检索（纯读，供添加入口） */
  marketSearch: (q: string, limit = 15) =>
    directClient.get<MarketSearchResponse>('/api/dividend/market/search', { q, limit }),

  /** 池外自选股清单 + 当月各数据文件就绪标记 */
  list: () => directClient.get<CustomStocksListResponse>('/api/dividend/custom-stocks'),

  /** 添加自选股（校验主板 → 落盘 → 提交 custom_ingest 后台采集） */
  add: (codes: string[], alsoFavorite = true) =>
    directClient.post<CustomStocksAddResponse>('/api/dividend/custom-stocks', {
      codes,
      also_favorite: alsoFavorite,
    }),

  /** 自选股补采/重采（codes 不传则补采全部自选股与最近失败项） */
  refresh: (codes?: string[]) =>
    directClient.post<CustomStocksAddResponse>('/api/dividend/custom-stocks/refresh', codes ? { codes } : {}),

  /** 删除自选股（纯池外股同步删当月 CSV 行；历史 AI 报告保留） */
  remove: (code: string, removeFavorite = true) =>
    directClient.delete<CustomStockDeleteResponse>(
      `/api/dividend/custom-stocks/${encodeURIComponent(code)}?remove_favorite=${removeFavorite}`,
    ),
};

/**
 * 定时任务管理 API（替代外部 n8n 触发）
 */
export const schedulerApi = {
  /**
   * 列出所有调度任务（含 cron / cron_human / enabled / next_run_time / last_run）
   */
  listJobs: () =>
    directClient.get<{ jobs: SchedulerJob[] }>('/api/dividend/scheduler/jobs'),

  /**
   * 启用或禁用某个任务
   */
  setEnabled: (jobId: string, enabled: boolean) =>
    directClient.patch<SchedulerJob>(
      `/api/dividend/scheduler/jobs/${jobId}`,
      { enabled }
    ),

  /**
   * 立即执行某个任务（异步，返回后用 getRuns 查结果）
   */
  runNow: (jobId: string) =>
    directClient.post<SchedulerTriggerResponse>(
      `/api/dividend/scheduler/jobs/${jobId}/run`,
      {}
    ),

  /**
   * 查任务最近 N 条执行历史
   */
  getRuns: (jobId: string, limit = 20) =>
    directClient.get<{ job_id: string; runs: SchedulerJobRun[]; total_returned: number }>(
      `/api/dividend/scheduler/jobs/${jobId}/runs`,
      { limit }
    ),
};
