import { useRefreshJobs, isRefreshActive } from './hooks/useRefreshJobs';
/**
 * 股息率模块自定义 Hooks
 * 封装组件中可复用的状态逻辑
 */
import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { dividendApi, dividendUpdateApi } from './api';
import type {
  DividendStock,
  DividendQueryParams,
  TechnicalIndicators,
  DeviationCache,
  RefreshState,
  RealtimePriceRequest,
  StockInfo,
  DividendStockWithTechnical,
  IndexRefreshItem,
  HoldingsStatus,
} from './types';

/**
 * 股息率数据 Hook
 *
 * enabled=false 时不发请求（按 Tab 按需加载）；enabled 由 false 变 true 时
 * 自动拉取（Tab 切回"全部"时恢复）。响应带序号：慢的旧响应不会覆盖新筛选结果。
 */
export function useDividendData(enabled: boolean = true, source?: DividendQueryParams['source']) {
  const [data, setData] = useState<DividendStock[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [lastUpdated, setLastUpdated] = useState<string | null>(null);
  const requestSeqRef = useRef(0);
  const sourceRef = useRef(source);
  sourceRef.current = source;

  const fetchData = useCallback(async (params?: DividendQueryParams) => {
    // source（来源筛选：全部/红利池/自选池）统一由本 Hook 注入，调用点无需各自透传；
    // 经 ref 读取，恒为调用方当前的 UI 选择
    const seq = ++requestSeqRef.current;
    setLoading(true);
    setError(null);
    try {
      const response = await dividendApi.getStocks({ ...params, source: sourceRef.current });
      if (seq !== requestSeqRef.current) return; // 旧响应，丢弃
      setData(response.items);
      setTotal(response.total);
      setLastUpdated(response.last_updated ?? null);
    } catch (err) {
      if (seq !== requestSeqRef.current) return;
      const message = err instanceof Error ? err.message : '获取数据失败';
      setError(message);
      console.error('Failed to fetch dividend data:', err);
    } finally {
      if (seq === requestSeqRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!enabled) return;
    // 默认参数：阈值 3.5%，降序排序
    fetchData({
      min_yield: 3.5,
      sort_by: 'avg_yield_3y',
      sort_order: 'desc',
    });
  }, [fetchData, enabled]);

  return { data, total, loading, error, refetch: fetchData, lastUpdated };
}

/**
 * 技术指标数据 Hook
 * 获取 M120 / 实时价 / 静态PE / PB
 *
 * enabled=false 时清空并跳过请求：档位监控等不需要全量 M120 的 Tab 不拉。
 *
 * 全量 M120（/m120?min_yield=0 本来就返回全部股票）先落在 state，
 * 再按当前展示的 code 派生出子集：搜索命中的阈值外股票也能拿到 M120/现价，
 * 且搜索每次命中不会重新拉一遍 M120。
 */
export function useTechnicalData(
  enabled: boolean,
  stockCodes: string[],
  refreshKey?: number,
) {
  const [technicalDataMap, setTechnicalDataMap] = useState<Map<string, TechnicalIndicators>>(new Map());
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** 最近一次成功拉取的时间戳（ISO 字符串），用于在卡片上展示现价更新时间 */
  const [priceUpdatedAt, setPriceUpdatedAt] = useState<string | null>(null);

  // 按内容去抖：调用方可能每渲染传新数组引用，key 不变则 memo 引用稳定，下游 effect 不重跑
  const stockCodesKey = JSON.stringify(stockCodes);
  const memoizedStockCodes = useMemo(() => JSON.parse(stockCodesKey) as string[], [stockCodesKey]);

  useEffect(() => {
    if (!enabled) {
      setTechnicalDataMap(new Map());
      setPriceUpdatedAt(null);
      return;
    }

    const fetchTechnicalData = async () => {
      setLoading(true);
      setError(null);

      try {
        // 并行获取 M120（含实时价 / 静态PE / PB）
        // 不传 min_yield，后端默认 0 = 不过滤，拿全部股票的实时价格
        const [m120Response] = await Promise.all([
          dividendApi.getM120Data({}),
        ]);

        const newTechnicalData = new Map<string, TechnicalIndicators>();

        // 处理 M120 数据（全量落盘，展示时再按 code 取用）
        const m120Map = new Map(m120Response.items.map(item => [item.code, item]));

        m120Map.forEach((m120, code) => {
          newTechnicalData.set(code, {
            m120: m120?.m120 ?? null,
            close: m120?.close ?? null,
            deviation: m120?.deviation ?? null,
            realtime: m120?.realtime ?? null,
            realtimeDeviation: m120?.realtime_deviation ?? null,
            yield_ttm: m120?.yield_ttm ?? null,
            pe: m120?.pe ?? null,
            pb: m120?.pb ?? null,
          });
        });

        setTechnicalDataMap(newTechnicalData);
        // 仅在成功填充数据时更新现价时间戳
        if (newTechnicalData.size > 0) {
          setPriceUpdatedAt(new Date().toISOString());
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : '获取技术指标数据失败';
        setError(message);
        console.error('Failed to fetch technical data:', err);
      } finally {
        setLoading(false);
      }
    };

    fetchTechnicalData();
  }, [enabled, refreshKey]);

  // 派生：只暴露当前展示的 code（其余留在 state 里供后续搜索命中直接取用）
  const technicalData = useMemo(() => {
    const subset = new Map<string, TechnicalIndicators>();
    memoizedStockCodes.forEach(code => {
      const item = technicalDataMap.get(code);
      if (item) subset.set(code, item);
    });
    return subset;
  }, [technicalDataMap, memoizedStockCodes]);

  return { technicalData, loading, error, priceUpdatedAt };
}

/**
 * 详情弹框状态 Hook
 */
export function useDetailModal() {
  const [isOpen, setIsOpen] = useState(false);
  const [modalType, setModalType] = useState<'quarterly' | 'sector' | 'yearly' | 'volatility' | null>(null);
  const [stock, setStock] = useState<DividendStock | null>(null);

  const open = useCallback((type: 'quarterly' | 'sector' | 'yearly' | 'volatility', stockData: DividendStock) => {
    setModalType(type);
    setStock(stockData);
    setIsOpen(true);
  }, []);

  const close = useCallback(() => {
    setIsOpen(false);
    // 延迟清空，等待动画完成
    setTimeout(() => {
      setModalType(null);
      setStock(null);
    }, 300);
  }, []);

  return { isOpen, modalType, stock, open, close };
}

// 实时价偏离度本地缓存：key 前缀与有效期。值恒定，放模块级——hook 依赖静态检查
// 对函数体内的表达式常量（如 24 * 60 * 60 * 1000）不放行
const CACHE_KEY_PREFIX = 'dividend-deviation-';
const CACHE_DURATION = 24 * 60 * 60 * 1000; // 1天（毫秒）

/**
 * 实时股价刷新 Hook
 */
export function useRefreshPrice() {
  const [refreshStates, setRefreshStates] = useState<Map<string, RefreshState>>(new Map());

  /**
   * 从 localStorage 读取缓存
   */
  const getCache = useCallback((code: string): DeviationCache | null => {
    try {
      const cached = localStorage.getItem(`${CACHE_KEY_PREFIX}${code}`);
      if (!cached) return null;

      const data: DeviationCache = JSON.parse(cached);
      const now = Date.now();

      // 检查缓存是否过期
      if (now - data.timestamp > CACHE_DURATION) {
        localStorage.removeItem(`${CACHE_KEY_PREFIX}${code}`);
        return null;
      }

      return data;
    } catch {
      return null;
    }
  }, []);

  /**
   * 保存到 localStorage
   */
  const setCache = useCallback((code: string, close: number, deviation: number) => {
    try {
      const data: DeviationCache = {
        close,
        deviation,
        timestamp: Date.now(),
      };
      localStorage.setItem(`${CACHE_KEY_PREFIX}${code}`, JSON.stringify(data));
    } catch (err) {
      console.error('Failed to save cache:', err);
    }
  }, []);

  /**
   * 刷新实时股价
   */
  const refresh = useCallback(async (request: RealtimePriceRequest): Promise<{ close: number; deviation: number } | null> => {
    const { code } = request;

    // 设置加载状态
    setRefreshStates(prev => {
      const newStates = new Map(prev);
      newStates.set(code, { loading: true, error: null });
      return newStates;
    });

    try {
      // 检查缓存
      const cached = getCache(code);
      if (cached) {
        setRefreshStates(prev => {
          const newStates = new Map(prev);
          newStates.set(code, { loading: false, error: null });
          return newStates;
        });
        return { close: cached.close, deviation: cached.deviation };
      }

      // 调用 API 获取实时股价
      const response = await dividendApi.getRealtimePrice(request);

      if (response.close && response.deviation != null) {
        // 保存到缓存
        setCache(code, response.close, response.deviation);

        // 更新状态
        setRefreshStates(prev => {
          const newStates = new Map(prev);
          newStates.set(code, { loading: false, error: null });
          return newStates;
        });

        return { close: response.close, deviation: response.deviation };
      }

      return null;
    } catch (err) {
      const message = err instanceof Error ? err.message : '刷新失败';
      setRefreshStates(prev => {
        const newStates = new Map(prev);
        newStates.set(code, { loading: false, error: message });
        return newStates;
      });
      console.error('Failed to refresh price:', err);
      return null;
    }
  }, [getCache, setCache]);

  /**
   * 获取指定股票的刷新状态
   */
  const getRefreshState = useCallback((code: string): RefreshState => {
    return refreshStates.get(code) || { loading: false, error: null };
  }, [refreshStates]);

  return { refresh, getRefreshState, getCache };
}

/**
 * 股票基础信息 Hook
 * 批量获取股票的交易所和申万行业信息（用于列表显示）
 */
export function useStockInfo(stockCodes: string[]) {
  const [stockInfoMap, setStockInfoMap] = useState<Map<string, StockInfo>>(new Map());
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // 按内容去抖：调用方可能每渲染传新数组引用，key 不变则 memo 引用稳定，下游 effect 不重跑
  const stockCodesKey = JSON.stringify(stockCodes);
  const memoizedStockCodes = useMemo(() => JSON.parse(stockCodesKey) as string[], [stockCodesKey]);

  useEffect(() => {
    if (memoizedStockCodes.length === 0) {
      setStockInfoMap(new Map());
      return;
    }

    const fetchStockInfo = async () => {
      setLoading(true);
      setError(null);

      try {
        const response = await dividendApi.getStocksInfo({ codes: memoizedStockCodes });

        const infoMap = new Map<string, StockInfo>();
        response.items.forEach(item => {
          infoMap.set(item.code, item);
        });

        setStockInfoMap(infoMap);
      } catch (err) {
        const message = err instanceof Error ? err.message : '获取股票信息失败';
        setError(message);
        console.error('Failed to fetch stock info:', err);
      } finally {
        setLoading(false);
      }
    };

    fetchStockInfo();
  }, [memoizedStockCodes]);

  return { stockInfoMap, loading, error };
}

/**
 * 股票对比功能 Hook
 */
export function useCompare(maxSelect: number = 5) {
  const [selectedStocks, setSelectedStocks] = useState<DividendStock[]>([]);
  const [isDrawerOpen, setIsDrawerOpen] = useState(false);

  /**
   * 切换选中状态
   */
  const toggleStock = useCallback((stock: DividendStock) => {
    setSelectedStocks(prev => {
      const exists = prev.some(s => s.code === stock.code);
      if (exists) {
        return prev.filter(s => s.code !== stock.code);
      }
      if (prev.length >= maxSelect) {
        return prev;
      }
      return [...prev, stock];
    });
  }, [maxSelect]);

  /**
   * 清空选中
   */
  const clearSelection = useCallback(() => {
    setSelectedStocks([]);
    setIsDrawerOpen(false);
  }, []);

  /**
   * 打开对比抽屉
   */
  const openDrawer = useCallback(() => {
    if (selectedStocks.length < 2) {
      return false;
    }
    setIsDrawerOpen(true);
    return true;
  }, [selectedStocks.length]);

  /**
   * 关闭对比抽屉
   */
  const closeDrawer = useCallback(() => {
    setIsDrawerOpen(false);
  }, []);

  /**
   * 移除股票
   */
  const removeStock = useCallback((code: string) => {
    setSelectedStocks(prev => prev.filter(s => s.code !== code));
  }, []);

  /**
   * 检查是否已选中
   */
  const isSelected = useCallback((code: string) => {
    return selectedStocks.some(s => s.code === code);
  }, [selectedStocks]);

  return {
    selectedStocks,
    isDrawerOpen,
    toggleStock,
    clearSelection,
    openDrawer,
    closeDrawer,
    removeStock,
    isSelected,
  };
}

/**
 * 高亮信息计算 Hook
 *
 * 「最优值」徽标规则（显式、可预期）：
 * - 高者为优（取 max）：3年股息率、ROE、扣非同比、3年CAGR、
 *   2025/2024/2023 年度股息率、最高涨幅
 * - 区间为优：分红比例 60%–80% 内取最接近 70% 者（>80% 是可持续性警示，不参与高亮）
 * - 低者为优（取 min）：昨日/M120 比率、最高跌幅（按绝对值）
 * - 不标徽标（跨公司不可直接比优劣）：股东户数、最新季度扣非金额（规模相关）
 */
export function useHighlights(stocks: DividendStock[]) {
  return useMemo(() => {
    const yieldIndex = stocks.findIndex(s => s.avg_yield_3y === Math.max(...stocks.map(s => s.avg_yield_3y ?? -Infinity)));
    // 昨日收盘/M120 比率，最小值为最优
    const ratioValues = stocks.map(s => {
      const technical = (s as DividendStockWithTechnical).technical;
      if (technical?.close && technical?.m120) {
        return technical.close / technical.m120;
      }
      return Infinity;
    });
    const ratioIndex = ratioValues.indexOf(Math.min(...ratioValues));
    // 最高涨幅，最大值为最优
    const highChangeValues = stocks.map(s => s.high_change_pct_2025 ?? -Infinity);
    const highChangeIndex = highChangeValues.indexOf(Math.max(...highChangeValues));
    // 最高跌幅，绝对值最小为最优
    const lowChangeValues = stocks.map(s => {
      const lowChange = s.low_change_pct_2025;
      if (lowChange === null || lowChange === undefined) return Infinity;
      return Math.abs(lowChange);
    });
    const lowChangeIndex = lowChangeValues.indexOf(Math.min(...lowChangeValues));

    // 扣非净利润同比，最大值为最优
    const nonRecurringYoYValues = stocks.map(s => s.net_profit_ex_non_recurring_yoy ?? -Infinity);
    const nonRecurringYoYIndex = nonRecurringYoYValues.indexOf(Math.max(...nonRecurringYoYValues));
    // 3年复合增长率，最大值为最优
    const cagr3yValues = stocks.map(s => s.net_profit_cagr_3y ?? -Infinity);
    const cagr3yIndex = cagr3yValues.indexOf(Math.max(...cagr3yValues));
    // 加权净资产收益率，最大值为最优
    const roeValues = stocks.map(s => s.roe ?? -Infinity);
    const roeIndex = roeValues.indexOf(Math.max(...roeValues));
    // 分红比例，60%–80% 为优（与主表 tooltip 一致：>80% 是可持续性警示，不是「越高分红越优」；
    // 多只在区间内时取最接近 70% 的，一只都不在区间则不高亮）
    let payoutRatioIndex: number | null = null;
    {
      const candidates = stocks
        .map((s, i) => {
          const v = s.payout_ratio;
          return v !== null && v !== undefined && v >= 60 && v <= 80 ? { i, dist: Math.abs(v - 70) } : null;
        })
        .filter((x): x is { i: number; dist: number } => x !== null);
      if (candidates.length > 0) {
        candidates.sort((a, b) => a.dist - b.dist);
        payoutRatioIndex = candidates[0].i;
      }
    }
    // 实时股息率（TTM），最大值为最优（technical 数据缺失的列不参与）
    const ttmYieldValues = stocks.map(s => {
      const t = (s as DividendStockWithTechnical).technical;
      return t?.yield_ttm ?? -Infinity;
    });
    const ttmYieldIndex = ttmYieldValues.indexOf(Math.max(...ttmYieldValues));
    // 年度股息率（2023/2024/2025），最大值为最优
    const yield2025Values = stocks.map(s => s.yield_2025 ?? -Infinity);
    const yield2025Index = yield2025Values.indexOf(Math.max(...yield2025Values));
    const yield2024Values = stocks.map(s => s.yield_2024 ?? -Infinity);
    const yield2024Index = yield2024Values.indexOf(Math.max(...yield2024Values));
    const yield2023Values = stocks.map(s => s.yield_2023 ?? -Infinity);
    const yield2023Index = yield2023Values.indexOf(Math.max(...yield2023Values));

    return {
      yieldIndex: yieldIndex >= 0 ? yieldIndex : null,
      ratioIndex: ratioIndex >= 0 ? ratioIndex : null,
      highChangeIndex: highChangeIndex >= 0 ? highChangeIndex : null,
      lowChangeIndex: lowChangeIndex >= 0 ? lowChangeIndex : null,
      nonRecurringYoYIndex: nonRecurringYoYIndex >= 0 ? nonRecurringYoYIndex : null,
      cagr3yIndex: cagr3yIndex >= 0 ? cagr3yIndex : null,
      roeIndex: roeIndex >= 0 ? roeIndex : null,
      payoutRatioIndex,
      ttmYieldIndex: ttmYieldIndex >= 0 ? ttmYieldIndex : null,
      yield2025Index: yield2025Index >= 0 ? yield2025Index : null,
      yield2024Index: yield2024Index >= 0 ? yield2024Index : null,
      yield2023Index: yield2023Index >= 0 ? yield2023Index : null,
    };
  }, [stocks]);
}

type UpdateState = {
  dividend: 'idle' | 'loading' | 'success' | 'error';
  m120: 'idle' | 'loading' | 'success' | 'error';
  realtime: 'idle' | 'loading' | 'success' | 'error';
  financial: 'idle' | 'loading' | 'success' | 'error';
  sw_industry: 'idle' | 'loading' | 'success' | 'error';
  shareholder: 'idle' | 'loading' | 'success' | 'error';
  board: 'idle' | 'loading' | 'success' | 'error';
  message?: string;
  dividend_failed_count?: number;
  dividend_failed_codes?: string[];
  dividend_target_count?: number;
  dividend_completed_count?: number;
  dividend_index_results?: IndexRefreshItem[];
  aux_message?: { sw_industry?: string; financial?: string; shareholder?: string; board?: string };
};

/**
 * 数据更新 Hook
 * 管理股息率、M120、实时股价的更新状态
 */
export function useDataUpdate() {
  const [state, setState] = useState<UpdateState>({
    dividend: 'idle',
    m120: 'idle',
    realtime: 'idle',
    financial: 'idle',
    sw_industry: 'idle',
    shareholder: 'idle',
    board: 'idle',
  });
  const [m120NeedsUpdate, setM120NeedsUpdate] = useState(true);
  const [m120MissingCodes, setM120MissingCodes] = useState<string[]>([]);
  const [dividendNeedsUpdate, setDividendNeedsUpdate] = useState(true);
  const [financialNeedsUpdate, setFinancialNeedsUpdate] = useState(true);
  const [financialMissingCodes, setFinancialMissingCodes] = useState<string[]>([]);
  const [boardMissingCodes, setBoardMissingCodes] = useState<string[]>([]);
  const [auxStatuses, setAuxStatuses] = useState<{
    sw_industry: import('./types').AuxDataStatus | null;
    financial: import('./types').AuxDataStatus | null;
    shareholder: import('./types').AuxDataStatus | null;
    board: import('./types').AuxDataStatus | null;
  }>({ sw_industry: null, financial: null, shareholder: null, board: null });

  // 4 个红利指数持仓刷新状态：updateDividend 完成后从 stats.index_results 同步过来；
  // 单指数刷新（refreshIndexHoldings）只更新该 code 的状态。
  const [indexResults, setIndexResults] = useState<IndexRefreshItem[] | undefined>(undefined);
  // 单指数刷新中标志（按 code 维度），用于徽章转圈
  const [indexRefreshing, setIndexRefreshing] = useState<Record<string, boolean>>({});
  // 持仓 CSV 覆盖度（来自 status 接口，进页面就有，不用点全量刷新）
  const [holdingsStatus, setHoldingsStatus] = useState<HoldingsStatus | undefined>(undefined);

  /**
   * 检查 M120 是否需要更新
   * @param minYield 前端当前 min_yield 阈值（与 status 接口对齐口径）
   */
  const checkM120Status = useCallback(async (minYield: number = 3.5) => {
    try {
      const status = await dividendApi.getM120Status({ min_yield: minYield });
      setM120NeedsUpdate(status.needs_update);
      setM120MissingCodes(status.missing_codes || []);
    } catch (err) {
      console.error('Failed to check M120 status:', err);
      setM120NeedsUpdate(true);
      setM120MissingCodes([]);
    }
  }, []);

  /**
   * 检查股息率是否需要更新
   */
  const checkDividendStatus = useCallback(async () => {
    try {
      const status = await dividendApi.getDividendStatus();
      setDividendNeedsUpdate(status.needs_update);
      setHoldingsStatus(status.holdings_status);
      setState(prev => ({
        ...prev,
        dividend: 'idle',  // 重置状态，让按钮根据 needs_update 显示正确文案
        dividend_target_count: status.target_count,
        dividend_completed_count: status.completed_count,
        dividend_failed_count: (status.target_count - status.completed_count),
        dividend_failed_codes: status.failed_codes,
      }));
    } catch (err) {
      console.error('Failed to check dividend status:', err);
      setDividendNeedsUpdate(true);
    }
  }, []);

  /**
   * 检查财务指标是否需要更新
   */
  const checkFinancialStatus = useCallback(async () => {
    try {
      const status = await dividendApi.getFinancialStatus();
      setFinancialNeedsUpdate((status.missing_count ?? 0) > 0);
      setFinancialMissingCodes(status.missing_codes || []);
    } catch (err) {
      console.error('Failed to check financial status:', err);
      setFinancialNeedsUpdate(true);
      setFinancialMissingCodes([]);
    }
  }, []);

  /**
   * 并行检查四项辅助数据状态。
   * financial 状态在这里一并提取 missing_codes，初始化不再单独请求
   * /financial/status（此前同一状态接口初始化时会被拉两次）。
   */
  const checkAuxStatus = useCallback(async () => {
    const [sw, fi, sh, bo] = await Promise.allSettled([
      dividendApi.getSwIndustryStatus(),
      dividendApi.getFinancialStatus(),
      dividendApi.getShareholderStatus(),
      dividendApi.getBoardStatus(),
    ]);
    setAuxStatuses({
      sw_industry: sw.status === 'fulfilled' ? sw.value : null,
      financial: fi.status === 'fulfilled' ? fi.value : null,
      shareholder: sh.status === 'fulfilled' ? sh.value : null,
      board: bo.status === 'fulfilled' ? bo.value : null,
    });
    // 同步提取 board / financial 的 missing_codes（用于增量补缺）
    const boardStatus = bo.status === 'fulfilled' ? bo.value : null;
    setBoardMissingCodes(boardStatus?.missing_codes || []);
    const financialStatus = fi.status === 'fulfilled' ? fi.value : null;
    setFinancialMissingCodes(financialStatus?.missing_codes || []);
  }, []);

  const refreshJobs = useRefreshJobs((kind) => {
    if (kind === 'm120') void checkM120Status();
    else { void checkFinancialStatus(); void checkAuxStatus(); }
  });
  // accept 引用终身稳定（内部 useCallback 产出）；解构出来作依赖，避免把每渲染新建的
  // refreshJobs 对象整个加进依赖导致回调逐渲染重建
  const { accept: acceptRefreshJob } = refreshJobs;

  // 初始化时检查状态（financial 状态由 checkAuxStatus 一并提供，不单独请求）
  useEffect(() => {
    checkM120Status();
    checkDividendStatus();
    checkAuxStatus();
  }, [checkM120Status, checkDividendStatus, checkAuxStatus]);

  /**
   * 更新股息率数据
   */
  const updateDividend = useCallback(async () => {
    setState(prev => ({ ...prev, dividend: 'loading', message: undefined }));
    try {
      const result = await dividendUpdateApi.refreshDividend();
      const failedCount = result.stats.failed_count;
      const total = result.stats.total_processed;
      const completed = result.stats.completed_count;
      // 如果全部成功（failedCount=0），不需要继续高亮
      setDividendNeedsUpdate(failedCount > 0);
      setState(prev => ({
        ...prev,
        dividend: 'success',
        message: result.message,
        dividend_failed_count: failedCount,
        dividend_failed_codes: result.stats.failed_codes,
        dividend_target_count: total,
        dividend_completed_count: completed,
        dividend_index_results: result.stats.index_results,
      }));
      // 同步到独立的徽章状态（覆盖单指数刷新留下的局部状态）
      setIndexResults(result.stats.index_results);
      // 刷新完成后重新检查状态
      await checkDividendStatus();
      return true;
    } catch (err) {
      const message = err instanceof Error ? err.message : '更新失败';
      setState(prev => ({ ...prev, dividend: 'error', message }));
      return false;
    }
  }, [checkDividendStatus]);

  /**
   * 单指数刷新持仓 CSV（只刷持仓，不算股息率）
   * 用于"全量刷新后某指数失败 → 点徽章单独重试"场景
   */
  const refreshIndexHoldings = useCallback(async (code: string) => {
    setIndexRefreshing(prev => ({ ...prev, [code]: true }));
    try {
      const result = await dividendUpdateApi.refreshIndexHoldings(code);
      // 用最新返回更新对应 code 的徽章状态
      setIndexResults(prev => {
        const next = [...(prev ?? [])];
        const idx = next.findIndex(x => x.code === code);
        if (idx >= 0) next[idx] = result;
        else next.push(result);
        return next;
      });
      // 同步到 UpdateState.dividend_index_results（让其他依赖该字段的组件也能拿到最新值）
      setState(prev => ({
        ...prev,
        dividend_index_results: (() => {
          const next = [...(prev.dividend_index_results ?? [])];
          const idx = next.findIndex(x => x.code === code);
          if (idx >= 0) next[idx] = result;
          else next.push(result);
          return next;
        })(),
      }));
      return result.success;
    } catch (err) {
      console.error('单指数刷新失败:', err);
      return false;
    } finally {
      setIndexRefreshing(prev => ({ ...prev, [code]: false }));
    }
  }, []);

  /**
   * 更新 M120 数据
   */
  const updateM120 = useCallback(async (codes?: string[]) => {
    setState(prev => ({ ...prev, m120: 'loading', message: undefined }));
    try {
      const result = await dividendUpdateApi.refreshM120(codes);
      acceptRefreshJob(result);
      setState(prev => ({ ...prev, m120: 'idle' }));
      return true;
    } catch (err) {
      const message = err instanceof Error ? err.message : '更新失败';
      setState(prev => ({ ...prev, m120: 'error', message }));
      return false;
    }
  }, [acceptRefreshJob]);

  /**
   * 更新实时价格
   */
  const updateRealtimeInfo = useCallback(async (codes?: string[]) => {
    setState(prev => ({ ...prev, realtime: 'loading', message: undefined }));
    try {
      const result = await dividendUpdateApi.refreshRealtimePrice(codes);
      setState(prev => ({ ...prev, realtime: 'success', message: result.message }));
      return true;
    } catch (err) {
      const message = err instanceof Error ? err.message : '更新失败';
      setState(prev => ({ ...prev, realtime: 'error', message }));
      return false;
    }
  }, []);

  /**
   * 更新财务指标数据
   */
  const updateFinancial = useCallback(async (codes?: string[], force = false) => {
    setState(prev => ({ ...prev, financial: 'loading', message: undefined }));
    try {
      const result = await dividendUpdateApi.refreshFinancial(codes, force);
      acceptRefreshJob(result);
      setState(prev => ({ ...prev, financial: 'idle' }));
      return true;
    } catch (err) {
      const message = err instanceof Error ? err.message : '更新失败';
      setState(prev => ({ ...prev, financial: 'error', message }));
      return false;
    }
  }, [acceptRefreshJob]);

  /**
   * 更新申万行业数据
   */
  const updateSwIndustry = useCallback(async (force = false) => {
    setState(prev => ({ ...prev, sw_industry: 'loading', message: undefined }));
    try {
      const r = await dividendUpdateApi.refreshSwIndustry(force);
      setState(prev => ({
        ...prev,
        sw_industry: 'success',
        aux_message: { ...prev.aux_message, sw_industry: r.message },
      }));
      await checkAuxStatus();
      return true;
    } catch (err) {
      const message = err instanceof Error ? err.message : '更新失败';
      setState(prev => ({ ...prev, sw_industry: 'error', message }));
      return false;
    }
  }, [checkAuxStatus]);

  /**
   * 更新股东户数数据
   */
  const updateShareholder = useCallback(async (force = false) => {
    setState(prev => ({ ...prev, shareholder: 'loading', message: undefined }));
    try {
      const r = await dividendUpdateApi.refreshShareholder(force);
      setState(prev => ({
        ...prev,
        shareholder: 'success',
        aux_message: { ...prev.aux_message, shareholder: r.message },
      }));
      await checkAuxStatus();
      return true;
    } catch (err) {
      const message = err instanceof Error ? err.message : '更新失败';
      setState(prev => ({ ...prev, shareholder: 'error', message }));
      return false;
    }
  }, [checkAuxStatus]);

  /**
   * 更新个股板块映射数据
   * @param codes 可选股票代码列表；不传=全量刷新，传=增量补缺
   * @param force 是否强制刷新（仅全量模式生效）
   */
  const updateBoard = useCallback(async (codes?: string[], force = false) => {
    setState(prev => ({ ...prev, board: 'loading', message: undefined }));
    try {
      const r = await dividendUpdateApi.refreshBoardMapping(codes, force);
      setState(prev => ({
        ...prev,
        board: 'success',
        aux_message: { ...prev.aux_message, board: r.message },
      }));
      await checkAuxStatus();
      return true;
    } catch (err) {
      const message = err instanceof Error ? err.message : '更新失败';
      setState(prev => ({ ...prev, board: 'error', message }));
      return false;
    }
  }, [checkAuxStatus]);

  return {
    state: {
      ...state,
      m120: isRefreshActive(refreshJobs.jobs.m120) ? 'loading' as const : state.m120,
      financial: isRefreshActive(refreshJobs.jobs.financial) ? 'loading' as const : state.financial,
    },
    refreshJobs,
    m120NeedsUpdate,
    m120MissingCodes,
    dividendNeedsUpdate,
    financialNeedsUpdate,
    financialMissingCodes,
    boardMissingCodes,
    auxStatuses,
    checkM120Status,
    checkDividendStatus,
    checkFinancialStatus,
    checkAuxStatus,
    updateDividend,
    updateM120,
    updateRealtimeInfo,
    updateFinancial,
    updateSwIndustry,
    updateShareholder,
    updateBoard,
    indexResults,
    indexRefreshing,
    refreshIndexHoldings,
    holdingsStatus,
  };
}
