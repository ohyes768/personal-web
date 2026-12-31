/**
 * 股息率页面
 * 展示高股息率股票列表及技术指标
 */
'use client';

import { RefreshJobProgress } from '@/components/RefreshJobProgress';

import { Suspense, useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import Link from 'next/link';
import { StarIcon as StarIconOutline, MagnifyingGlassIcon } from '@heroicons/react/24/outline';
import { ScreeningTab } from '@/components/ScreeningTab';
import { DividendTable } from '@/components/DividendTable';
import { StockSearchBar } from '@/components/StockSearchBar';
import { DetailModal } from '@/components/DetailModal';
import { CompareFloatingBar } from '@/components/CompareFloatingBar';
import { CompareDrawer } from '@/components/CompareDrawer';
import { AlertSettingsModal } from '@/components/AlertSettingsModal';
import { FavoritesTrackingTab } from '@/components/FavoritesTrackingTab';
import { SchedulerSettingsModal } from '@/components/SchedulerSettingsModal';
import { DataUpdateDrawer } from '@/components/DataUpdateDrawer';
import { AgentBatchDoc } from '@/components/AgentBatchDoc';
import { CustomIngestProgress } from '@/components/CustomIngestProgress';
import { AddCustomStockModal } from '@/components/AddCustomStockModal';
import { CustomStocksDrawerSection } from '@/components/CustomStocksDrawerSection';
import { ToastHost, showToast } from '@/lib/toast';
import { useDividendData, useTechnicalData, useDetailModal, useCompare, useDataUpdate } from '@/lib/hooks';
import { useWatchlist } from '@/lib/hooks/useWatchlist';
import { useStockSearch } from '@/lib/hooks/useStockSearch';
import { useAlertsStatus } from '@/lib/hooks/useAlertsStatus';
import { useRealtimePrices } from '@/lib/hooks/useRealtimePrices';
import { useCustomStocks } from '@/lib/hooks/useCustomStocks';
import { useMarketSearch } from '@/lib/hooks/useMarketSearch';
import { dividendApi } from '@/lib/api';
import { normalizeSearchKeyword } from '@/lib/stock-search';
import type { DividendStock, DividendStockWithTechnical, AlertConfigRequest, AlertStatusItem, IndexRefreshItem, HoldingsStatus, PriceItem, TechnicalIndicators, MarketSearchItem } from '@/lib/types';

const MAX_COMPARE_SELECT = 5;
type TabKey = 'all' | 'alerts' | 'screening';

/**
 * 红利指数徽章白名单（与 fetcher.py 的 DIVIDEND_INDEXES + ALT_API_INDEXES 对齐）
 * 注意：932315 名为"中证红利质量"、931468 名为"红利质量"——徽章只展示 code 避免歧义，
 * hover tooltip 显示完整 name（来自后端）
 */
const CORE_DIVIDEND_INDEXES: { code: string; label: string; name: string }[] = [
  // 核心 4 个（中证系列，csindex 接口）
  { code: '000922', label: '000922', name: '中证红利' },
  { code: '932315', label: '932315', name: '中证红利质量' },
  { code: '932309', label: '932309', name: '红利增长' },
  { code: '931468', label: '931468', name: '红利质量' },
  // 扩展（中证/上证系列，csindex 接口）
  { code: '000015', label: '000015', name: '上证红利' },
  { code: '000824', label: '000824', name: '中证国企红利' },
  { code: '000825', label: '000825', name: '中证央企红利' },
  { code: 'H30269', label: 'H30269', name: '红利低波' },
  { code: '930955', label: '930955', name: '红利低波100' },
  { code: 'H30089', label: 'H30089', name: '红利潜力' },
  // 深交所系列（ak.index_stock_cons 接口）
  { code: '399324', label: '399324', name: '深证红利' },
];

/**
 * 红利指数持仓刷新状态下拉面板
 * 触发按钮：「指数状态 X/Y ▾」，颜色随状态变（绿/黄/红/灰）
 * 展开后 8 行详情：code + 名称 + 状态 + 成分数/错误 + 失败行可重试
 */
function IndexStatusPopover({
  results,
  holdingsStatus,
  refreshing,
  onRetry,
  open,
  onToggle,
  onClose,
}: {
  results?: IndexRefreshItem[];
  holdingsStatus?: HoldingsStatus;
  refreshing: Record<string, boolean>;
  onRetry: (code: string) => void;
  open: boolean;
  onToggle: () => void;
  onClose: () => void;
}) {
  const totalCount = CORE_DIVIDEND_INDEXES.length;

  // 单行数据合并：优先 indexResults（精确状态），其次 holdingsStatus（CSV 覆盖度），最后 unknown
  type RowState =
    | { kind: 'refreshed_success'; item: IndexRefreshItem }
    | { kind: 'refreshed_failed'; item: IndexRefreshItem }
    | { kind: 'in_holdings' }
    | { kind: 'missing_in_holdings' }
    | { kind: 'unknown' };

  function getRowState(code: string): RowState {
    const irItem = results?.find(r => r.code === code);
    if (irItem) {
      // 单指数刷成功判断：success（持仓刷成功）+ prefilter_resynced（prefilter 重算也成功）
      // 旧后端响应无 prefilter_resynced 字段时 ?? true 兜底，保持向后兼容
      const isFullSuccess =
        irItem.success && (irItem.prefilter_resynced ?? true);
      return isFullSuccess
        ? { kind: 'refreshed_success', item: irItem }
        : { kind: 'refreshed_failed', item: irItem };
    }
    if (holdingsStatus) {
      if (holdingsStatus.actual_index_codes.includes(code)) {
        return { kind: 'in_holdings' };
      }
      return { kind: 'missing_in_holdings' };
    }
    return { kind: 'unknown' };
  }

  // 触发按钮统计
  let successCount = 0;
  let failedCount = 0;
  CORE_DIVIDEND_INDEXES.forEach(({ code }) => {
    const s = getRowState(code);
    if (s.kind === 'refreshed_success' || s.kind === 'in_holdings') successCount++;
    else if (s.kind === 'refreshed_failed' || s.kind === 'missing_in_holdings') failedCount++;
  });
  const hasAnyData = successCount + failedCount > 0;
  const anyRefreshing = Object.values(refreshing).some(Boolean);

  // 触发按钮配色
  const btnClass = !hasAnyData
    ? 'bg-paper-tint text-gray-400 border border-rule hover:text-ink-strong'
    : successCount === totalCount
      ? 'bg-good-tint text-emerald-700 border border-emerald-400/40 hover:bg-good-tint/70'
      : failedCount === totalCount
        ? 'bg-bad-tint text-red-700 border border-red-400/40 hover:bg-bad-tint/70'
        : 'bg-warn-tint text-amber-900 border border-amber-400/40 hover:bg-warn-tint/70';

  return (
    <div className="relative">
      <button
        type="button"
        onClick={onToggle}
        disabled={anyRefreshing}
        title="红利指数持仓刷新状态"
        aria-expanded={open}
        aria-haspopup="dialog"
        className={`
          px-3 py-2 rounded font-medium transition-all flex items-center gap-1.5 text-sm whitespace-nowrap
          ${btnClass}
          ${anyRefreshing ? 'opacity-60 cursor-wait' : 'cursor-pointer'}
        `}
      >
        {anyRefreshing ? (
          <svg className="w-3 h-3 animate-spin" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" />
          </svg>
        ) : successCount === totalCount && hasAnyData ? (
          <span className="text-green-400">✓</span>
        ) : failedCount > 0 && hasAnyData ? (
          <span className="text-amber-400">⚠</span>
        ) : null}
        <span>指数 {hasAnyData ? `${successCount}/${totalCount}` : `-${totalCount}`}</span>
        <svg
          className={`w-3 h-3 transition-transform ${open ? 'rotate-180' : ''}`}
          fill="none" stroke="currentColor" viewBox="0 0 24 24"
        >
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
        </svg>
      </button>

      {open && (
        <div className="absolute right-0 mt-2 w-96 bg-paper-card border border-rule rounded-lg shadow-xl z-50">
          <div className="px-3 py-2 border-b border-rule flex justify-between items-center">
            <span className="font-medium text-ink text-sm">红利指数持仓状态</span>
            <button
              type="button"
              onClick={onClose}
              className="text-ink-muted hover:text-ink-strong text-xs"
              aria-label="关闭"
            >✕</button>
          </div>
          <div className="px-3 pt-1.5 text-[11px] text-ink-soft">持仓缺失 = 成分股名单未同步，点击「重试」重新拉取</div>
          <div className="max-h-96 overflow-y-auto">
            {CORE_DIVIDEND_INDEXES.map(({ code, label, name }, idx) => {
              const state = getRowState(code);
              const isRefreshing = refreshing[code];
              return (
                <div
                  key={code}
                  className={`px-3 py-2 flex items-center gap-2 text-sm ${idx < CORE_DIVIDEND_INDEXES.length - 1 ? 'border-b border-rule/30' : ''}`}
                >
                  <span className="font-mono text-xs text-ink-muted w-16 shrink-0">{label}</span>
                  <span className="text-ink flex-1 truncate min-w-0">
                    {state.kind === 'refreshed_success' || state.kind === 'refreshed_failed'
                      ? (state.item.name || name)
                      : name}
                  </span>
                  {isRefreshing ? (
                    <span className="text-xs text-ink-muted animate-pulse shrink-0">刷新中…</span>
                  ) : state.kind === 'refreshed_success' ? (
                    <span className="text-xs text-green-400 shrink-0">✓ {state.item.constituents_count}只</span>
                  ) : state.kind === 'refreshed_failed' ? (
                    <>
                      <span
                        className="text-xs text-red-400 shrink-0 max-w-32 truncate"
                        title={
                          state.item.prefilter_resynced === false
                            ? `成分股名单同步失败：${state.item.prefilter_error || '详见后端日志'}`
                            : state.item.error || '失败'
                        }
                      >
                        ✗{' '}
                        {state.item.prefilter_resynced === false
                          ? '成分股同步失败'
                          : state.item.error || '失败'}
                      </span>
                      <button
                        type="button"
                        onClick={() => onRetry(code)}
                        className="text-xs px-2 py-0.5 bg-red-900/40 text-red-300 hover:bg-red-900/60 rounded shrink-0"
                      >重试</button>
                    </>
                  ) : state.kind === 'in_holdings' ? (
                    <span className="text-xs text-green-400 shrink-0">✓ 持仓已有</span>
                  ) : state.kind === 'missing_in_holdings' ? (
                    <>
                      <span className="text-xs text-red-400 shrink-0">✗ 持仓缺失</span>
                      <button
                        type="button"
                        onClick={() => onRetry(code)}
                        className="text-xs px-2 py-0.5 bg-red-900/40 text-red-300 hover:bg-red-900/60 rounded shrink-0"
                      >重试</button>
                    </>
                  ) : (
                    <span className="text-xs text-ink-muted shrink-0">未刷新</span>
                  )}
                </div>
              );
            })}
          </div>
          {!hasAnyData && (
            <div className="px-3 py-2 border-t border-rule text-xs text-ink-muted">
              点击「更新股息率」触发刷新后查看状态
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * 数据更新抽屉里的任务行：左侧名称 + 状态副文案，右侧「更新」动作按钮。
 * tone 决定左状态色条；传 onToggle 时整行可点（展开子列表）。
 */
function UpdateTaskRow({
  label,
  sub,
  tone,
  actionLabel = '更新',
  onAction,
  actionDisabled = false,
  onToggle,
  expanded = false,
  children,
}: {
  label: string;
  sub: React.ReactNode;
  tone: 'idle' | 'pending' | 'loading' | 'ok';
  actionLabel?: string;
  onAction?: () => void;
  actionDisabled?: boolean;
  onToggle?: () => void;
  expanded?: boolean;
  children?: React.ReactNode;
}) {
  return (
    <div>
      <div
        onClick={onToggle}
        className={`
          flex items-center gap-3 px-3 pl-[13px] py-2.5 border-l-[3px] transition-colors
          ${tone === 'loading'
            ? 'border-l-info'
            : tone === 'pending'
              ? 'border-l-amber-400'
              : tone === 'ok'
                ? 'border-l-good'
                : 'border-l-rule'}
          ${onToggle ? 'cursor-pointer hover:bg-paper-tint' : ''}
        `}
      >
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-1.5">
            <span className="text-[13px] font-medium text-ink">{label}</span>
            {onToggle && (
              <svg className={`w-3 h-3 text-ink-muted transition-transform ${expanded ? 'rotate-180' : ''}`} fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
              </svg>
            )}
          </div>
          <div className="mt-0.5 text-[11px] text-ink-muted">{sub}</div>
        </div>
        {onAction && (
          <button
            type="button"
            disabled={actionDisabled}
            onClick={(e) => { e.stopPropagation(); onAction(); }}
            className={`
              flex-shrink-0 text-[11px] font-medium px-2.5 py-1 rounded border transition-colors
              ${actionDisabled
                ? 'border-rule text-ink-soft cursor-not-allowed'
                : 'border-rule-strong text-ink hover:bg-accent hover:border-accent hover:text-white'}
            `}
          >
            {actionLabel}
          </button>
        )}
      </div>
      {expanded && children}
    </div>
  );
}

/**
 * 把后端返回的 AlertStatusItem 转成 AlertSettingsModal 的 currentConfig 入参
 */
/** 数据新鲜度短格式：ISO 时间（含时区）→「12-09 16:07」，解析失败原样返回 */
function formatDataUpdatedAt(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function buildCurrentConfig(item: AlertStatusItem | undefined): AlertConfigRequest | null {
  if (!item) return null;
  return {
    levels: item.levels ?? {
      heavy_position: null,
      add_position: null,
      reduce_position: null,
      full_exit: null,
    },
  };
}

/**
 * 把 /prices 返回的现价项转成技术指标对象：档位设置弹框在"全部"Tab 之外
 * 打开时没有全量 M120，用现价通道补 close/realtime/PE/PB/yield_ttm，
 * M120/偏离度保持空（组件已有空值处理）。
 */
function priceToTechnical(price?: PriceItem): TechnicalIndicators | undefined {
  if (!price) return undefined;
  return {
    m120: null,
    close: price.close ?? null,
    deviation: null,
    realtime: price.realtime ?? null,
    realtimeDeviation: null,
    yield_ttm: price.yield_ttm ?? null,
    pe: price.pe ?? null,
    pb: price.pb ?? null,
  };
}

export default function DividendPage() {
  return (
    <Suspense fallback={<div className="container mx-auto px-8 py-8 min-h-screen bg-paper" />}>
      <DividendPageContent />
    </Suspense>
  );
}

function DividendPageContent() {
  // 交易所筛选
  const [exchangeFilter, setExchangeFilter] = useState<string>('');
  // 股息率阈值输入
  const [minYieldInput, setMinYieldInput] = useState('3.5');
  // 股票搜索输入：命中完整收集池（不受股息率阈值限制）
  const [searchInput, setSearchInput] = useState('');
  const searchKeyword = normalizeSearchKeyword(searchInput);
  // 导出失败行内提示（替代原生 alert，与筛选区「查询中…」同一位置）
  const [exportError, setExportError] = useState<string | null>(null);

  // URL query 同步 tab（?tab=alerts）+ 收藏过滤（?fav=1）
  // 提前解析：主列表/技术指标按 Tab 按需加载依赖 activeTab（11-02 提速任务）
  const router = useRouter();
  const searchParams = useSearchParams();
  const tabParam = searchParams.get('tab');
  const activeTab: TabKey = tabParam === 'alerts' ? 'alerts' : tabParam === 'screening' ? 'screening' : 'all';
  // 兼容旧 ?tab=watchlist 书签 → 等价于 all + 只看收藏
  const favOnly = searchParams.get('fav') === '1' || tabParam === 'watchlist';
  // 搜索只在「全部」页生效
  const searchActive = activeTab === 'all' && searchKeyword.length > 0;
  const handleTabChange = useCallback((tab: TabKey) => {
    const params = new URLSearchParams(searchParams.toString());
    if (tab === 'all') params.delete('tab');
    else params.set('tab', tab);
    const qs = params.toString();
    router.replace(qs ? `?${qs}` : '?', { scroll: false });
  }, [router, searchParams]);
  const handleToggleFav = useCallback(() => {
    const params = new URLSearchParams(searchParams.toString());
    if (favOnly) { params.delete('fav'); if (params.get('tab') === 'watchlist') params.delete('tab'); }
    else params.set('fav', '1');
    const qs = params.toString();
    router.replace(qs ? `?${qs}` : '?', { scroll: false });
  }, [router, searchParams, favOnly]);

  // 来源筛选（?source=index|custom；不带=全部）：红利池/池外自选池分开看。
  // 自选池在后端绕过股息率阈值（低息/零息自选股不被隐藏）。
  const sourceParam = searchParams.get('source');
  const sourceFilter: 'index' | 'custom' | '' = sourceParam === 'custom' ? 'custom' : sourceParam === 'index' ? 'index' : '';
  const handleSourceChange = useCallback((source: 'index' | 'custom' | '') => {
    const params = new URLSearchParams(searchParams.toString());
    if (source) params.set('source', source);
    else params.delete('source');
    const qs = params.toString();
    router.replace(qs ? `?${qs}` : '?', { scroll: false });
  }, [router, searchParams]);

  // 股息率数据：仅"全部"Tab 加载主列表；档位监控/选股关注不拉全量 stocks
  const { data, total, loading, error, refetch } = useDividendData(activeTab === 'all', sourceFilter || undefined);

  // 已生效的筛选条件（副标题与重试按钮读它，不读输入框里的未应用值）；
  // source 初始值取 URL 直进值，避免挂载拉取后 350ms 再重发一遍相同请求
  const [appliedFilter, setAppliedFilter] = useState<{ exchange: string; min_yield: number; source: 'index' | 'custom' | '' }>({ exchange: '', min_yield: 3.5, source: sourceFilter });
  const prevTabRef = useRef<TabKey | null>(null);
  // 筛选即改即生效：交易所即选即生效、股息率输入停 350ms 后自动应用（替代手动点「查询」）；
  // 来源切换同样进这条链路；切回「全部」tab 时按已生效条件重拉（useDividendData 回 tab 只会拉默认 3.5）
  useEffect(() => {
    if (activeTab !== 'all' || favOnly) {
      prevTabRef.current = activeTab;
      return;
    }
    const wasAway = prevTabRef.current !== null && prevTabRef.current !== 'all';
    prevTabRef.current = 'all';
    const timer = setTimeout(() => {
      const min_yield = minYieldInput === '' ? 3.5 : (parseFloat(minYieldInput) || 0);
      const changed = min_yield !== appliedFilter.min_yield || exchangeFilter !== appliedFilter.exchange || sourceFilter !== appliedFilter.source;
      // 切回 tab 时 useDividendData 会按默认 3.5 + 当前 source 拉一次；若已生效条件就是默认值，
      // 不再重发第二遍相同请求（source 不进 isDefault：mount 拉取已带当前 source，再判断会双请求）
      const isDefault = min_yield === 3.5 && exchangeFilter === '';
      if (!changed && (!wasAway || isDefault)) return;
      setAppliedFilter({ exchange: exchangeFilter, min_yield, source: sourceFilter });
      refetch({ min_yield, exchange: exchangeFilter || undefined });
      setRefreshKey(k => k + 1);
    }, 350);
    return () => clearTimeout(timer);
  }, [minYieldInput, exchangeFilter, sourceFilter, activeTab, favOnly, appliedFilter, refetch]);

  // 全量股票数（来自 /api/dividend/stats，未应用 min_yield 筛选）。
  // mount 时拉一次、与 activeTab 无关：头部副标题与「全部」徽标在任意 tab 都显示稳定值，
  // 避免切走 tab 时因 useDividendData 停止拉取而把计数清零。
  const [totalCollected, setTotalCollected] = useState<number | null>(null);
  // 数据新鲜度（主视图可见：长期跟踪者的第一反应是「这是不是旧数据」）
  const [dataUpdatedAt, setDataUpdatedAt] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    dividendApi.getStats().then((s) => {
      if (!cancelled) {
        setTotalCollected(s.total_stocks);
        setDataUpdatedAt(s.csv_last_modified);
      }
    }).catch((err) => {
      // 接口失败时静默降级——头部文案显示「共 X 只」即可
      console.error('获取全量股票数失败:', err);
    });
    return () => { cancelled = true; };
  }, []);

  // 刷新计数，用于强制表格重新渲染
  const [refreshKey, setRefreshKey] = useState(0);

  // 键盘加速器：1/2/3 切 tab（输入框内不触发，对新手不可见、不干扰）
  useEffect(() => {
    const handleKey = (e: KeyboardEvent) => {
      if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)) return;
      const map: Record<string, TabKey> = { '1': 'all', '2': 'alerts', '3': 'screening' };
      const tab = map[e.key];
      if (tab) { e.preventDefault(); handleTabChange(tab); }
    };
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [handleTabChange]);

  // 输出报告下拉菜单开关
  const [exportOpen, setExportOpen] = useState(false);

  // 更新辅助数据下拉菜单开关
  const [auxOpen, setAuxOpen] = useState(false);
  const [auxForce, setAuxForce] = useState(false);
  // 每行独立的"强制"开关：key = 'sw_industry' | 'financial' | 'shareholder' | 'board'
  const [auxForceMap, setAuxForceMap] = useState<Record<string, boolean>>({});

  // 红利指数状态 popover 开关
  const [indexPopoverOpen, setIndexPopoverOpen] = useState(false);
  const indexPopoverRef = useRef<HTMLDivElement>(null);

  // 指数 popover：点击外部 / Esc 关闭；辅助数据为内嵌展开，Esc 关闭即可
  useEffect(() => {
    const handleClick = (e: MouseEvent) => {
      if (indexPopoverOpen && indexPopoverRef.current && !indexPopoverRef.current.contains(e.target as Node)) {
        setIndexPopoverOpen(false);
      }
    };
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setAuxOpen(false);
        setIndexPopoverOpen(false);
      }
    };
    if (auxOpen || indexPopoverOpen) {
      document.addEventListener('mousedown', handleClick);
      document.addEventListener('keydown', handleKey);
    }
    return () => {
      document.removeEventListener('mousedown', handleClick);
      document.removeEventListener('keydown', handleKey);
    };
  }, [auxOpen, indexPopoverOpen]);

  // 下载报告（A4 一图版 / 手机竖版）
  const downloadReport = async (type: 'a4' | 'carousel') => {
    setExportOpen(false);
    const config = type === 'a4'
      ? { endpoint: '/api/dividend/report/one-pager', prefix: 'dividend_one_pager' }
      : { endpoint: '/api/dividend/report/carousel', prefix: 'dividend_carousel' };
    try {
      // 走前端 catch-all 代理（apps/dividend/src/app/api/dividend/report/.../route.ts）
      // 不再硬编码后端 URL，避免生产部署 404
      const response = await fetch(config.endpoint);
      if (!response.ok) throw new Error('生成报告失败');
      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${config.prefix}_${new Date().toISOString().slice(0, 10)}.html`;
      a.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      console.error('导出报告失败:', err);
      setExportError('导出报告失败，请稍后重试');
    }
  };

  // 导出 CSV 表格（当前筛选结果全字段）
  const downloadCsv = () => {
    setExportOpen(false);
    const headers = [
      '股票代码', '股票名称', '交易所', '申万一级行业', '申万二级行业', '申万三级行业',
      '3年平均股息率(%)', '实时股息率(%)', '实时股息率TTM(%)',
      'M120', '实时价格', '收盘价/M120',
      '股东户数(万)', '股东人数增幅(%)', '人均持股',
      '扣非净利润同比(%)', '3年复合增长率(%)',
      '最近年报年度', 'EPS(元)', '分红比例(%)'
    ];

    const rows = stocksWithTechnical.map(stock => {
      const tech = stock.technical;
      const yield_3y = stock.avg_yield_3y ? stock.avg_yield_3y.toFixed(2) : '';
      const realtime_yield = (stock.dividend_2025 && tech?.realtime)
        ? (stock.dividend_2025 / tech.realtime * 100).toFixed(2) : '';
      const yield_ttm = tech?.yield_ttm ? tech.yield_ttm.toFixed(2) : '';
      const m120 = tech?.m120 ? tech.m120.toFixed(2) : '';
      const realtime = tech?.realtime ? tech.realtime.toFixed(2) : '';
      const deviation = tech?.realtimeDeviation ? tech.realtimeDeviation.toFixed(2) : '';
      const shareholder_count = stock.shareholder_count
        ? (stock.shareholder_count / 10000).toFixed(1) : '';
      const shareholder_change = stock.shareholder_change_pct
        ? stock.shareholder_change_pct.toFixed(2) : '';
      const per_share = stock.per_share_holding
        ? stock.per_share_holding.toFixed(0) : '';
      const yoy = stock.net_profit_ex_non_recurring_yoy != null
        ? stock.net_profit_ex_non_recurring_yoy.toFixed(2) : '无法计算';
      const cagr = stock.net_profit_cagr_3y != null
        ? stock.net_profit_cagr_3y.toFixed(2) : '无法计算';
      const eps_year_csv = stock.eps_year ?? '';
      const eps_csv = stock.eps != null ? stock.eps.toFixed(4) : '';
      const payout_csv = stock.payout_ratio != null ? stock.payout_ratio.toFixed(2) : '';

      return [
        stock.code, stock.name, stock.exchange,
        stock.sw_level1 || '', stock.sw_level2 || '', stock.sw_level3 || '',
        yield_3y, realtime_yield, yield_ttm,
        m120, realtime, deviation,
        shareholder_count, shareholder_change, per_share,
        yoy, cagr,
        eps_year_csv, eps_csv, payout_csv
      ].join(',');
    });

    const csv = [headers.join(','), ...rows].join('\n');
    const blob = new Blob([String.fromCharCode(0xfeff) + csv], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `dividend_export_${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  // 详情弹框
  const detailModal = useDetailModal();

  // 对比功能
  const compare = useCompare(MAX_COMPARE_SELECT);

  // 数据更新功能
  const { refreshJobs, state: updateState, m120NeedsUpdate, m120MissingCodes, dividendNeedsUpdate, financialNeedsUpdate, financialMissingCodes, boardMissingCodes, auxStatuses, checkAuxStatus, updateDividend, updateM120, updateRealtimeInfo, updateFinancial, updateSwIndustry, updateShareholder, updateBoard, indexResults, indexRefreshing, refreshIndexHoldings, holdingsStatus } = useDataUpdate();

  // 池外自选股：清单 + 采集任务（ingestJob 从 useRefreshJobs 注入，终态自动刷新清单）
  // accept 引用终身稳定（useRefreshJobs 内 useCallback 产出），用于把新提交的采集任务立即纳入轮询
  const customStocks = useCustomStocks(true, refreshJobs.jobs.custom_ingest);
  const { accept: acceptCustomJob } = refreshJobs;
  const [addModalOpen, setAddModalOpen] = useState(false);
  const customStockCodes = useMemo(() => new Set(customStocks.items.map(i => i.code)), [customStocks.items]);
  // 刷新任务终态只处理一次：非"全部"Tab 时跳过主列表 refetch，切回时由 enabled 重新拉
  const lastRevisionRef = useRef(0);
  // minYieldInput 是输入框受控值，逐字符变化；刻意不进下方 effect 依赖（否则每次按键
  // 都 refetch + 整表重挂载），触发时经 ref 读最新值
  const minYieldInputRef = useRef(minYieldInput);
  useEffect(() => { minYieldInputRef.current = minYieldInput; }, [minYieldInput]);
  useEffect(() => {
    if (!refreshJobs.revision || lastRevisionRef.current === refreshJobs.revision) return;
    lastRevisionRef.current = refreshJobs.revision;
    if (activeTab !== 'all') return;
    setRefreshKey(k => k + 1);
    void refetch({ min_yield: parseFloat(minYieldInputRef.current) || 0, sort_by: 'avg_yield_3y', sort_order: 'desc' });
  }, [refreshJobs.revision, refetch, activeTab]);


  // 收藏（watchlist）
  const watchlist = useWatchlist();

  // 股票搜索：只看收藏时把范围收窄到收藏 codes
  // （收藏为空时传 '' 而不是 undefined——空 codes 会被后端当成「不过滤」，会退化成全池搜索）
  const searchScopeCodes = useMemo(
    () => (favOnly ? [...watchlist.codes].join(',') : undefined),
    [favOnly, watchlist.codes],
  );
  const { results: searchResults, loading: searchLoading, error: searchError } = useStockSearch(
    activeTab === 'all',
    searchKeyword,
    searchScopeCodes,
  );

  // 股票代码列表：阈值内代码 ∪ 搜索命中代码
  // （搜索命中的是阈值外的已收集股票，也要能拿到 M120/现价）
  const stockCodes = useMemo(() => {
    if (searchResults.length === 0) return data.map(s => s.code);
    const codes = new Set(data.map(s => s.code));
    searchResults.forEach(stock => codes.add(stock.code));
    return [...codes];
  }, [data, searchResults]);

  // 技术指标数据：仅"全部"Tab 拉全量 M120；档位监控的现价走 /prices 独立通道
  const { technicalData } = useTechnicalData(activeTab === 'all', stockCodes, refreshKey);

  const [favoriteStocks, setFavoriteStocks] = useState<DividendStock[]>([]);
  const [favoriteLoadError, setFavoriteLoadError] = useState('');
  useEffect(() => {
    let cancelled = false;
    if (watchlist.codes.size === 0) { setFavoriteStocks([]); return; }
    // 精确按收藏 codes 请求：档位监控/只看收藏不再拉全量 stocks（阈值外收藏靠 min_yield=0 保留）
    dividendApi.getStocks({ min_yield: 0, codes: [...watchlist.codes].join(',') }).then(response => {
      if (!cancelled) { setFavoriteStocks(response.items); setFavoriteLoadError(''); }
    }).catch(err => { if (!cancelled) setFavoriteLoadError(err instanceof Error ? err.message : '收藏资料加载失败'); });
    return () => { cancelled = true; };
  }, [watchlist.codes, refreshKey]);
  const independentFavorites: DividendStockWithTechnical[] = useMemo(() => [...watchlist.codes].map(code => {
    const stock = favoriteStocks.find(item => item.code === code) || data.find(item => item.code === code)
      || { code, name: '资料待补', exchange: '' };
    return { ...stock, technical: technicalData.get(code) };
  }), [watchlist.codes, favoriteStocks, data, technicalData]);

  // 档位监控状态
  const alertsStatus = useAlertsStatus();
  // 档位副标题只宣称事实：已配置档位监控的数量（加载完成前为 null，不展示半句）
  const alertsConfiguredCount = alertsStatus.loading
    ? null
    : [...alertsStatus.alertMap.values()].filter(a => a.has_levels).length;
  const [alertStock, setAlertStock] = useState<DividendStock | null>(null);
  const [alertOpen, setAlertOpen] = useState(false);
  // 点「档位」但股票不在当前列表（列表已变更）：行内提示+重试，不用原生 alert()
  const [openAlertError, setOpenAlertError] = useState<string | null>(null);
  const [schedulerOpen, setSchedulerOpen] = useState(false);
  const [dataUpdateOpen, setDataUpdateOpen] = useState(false);

  // 数据更新抽屉：辅助数据子项与汇总状态
  const auxItems: Array<{
    key: 'sw_industry' | 'financial' | 'shareholder' | 'board';
    label: string;
    sub: string;
    status: typeof auxStatuses.sw_industry;
    updateFn: (force: boolean) => Promise<unknown>;
    loadingKey: 'sw_industry' | 'financial' | 'shareholder' | 'board';
  }> = [
    { key: 'sw_industry', label: '申万行业', sub: '申万一级/二级/三级', status: auxStatuses.sw_industry, updateFn: updateSwIndustry, loadingKey: 'sw_industry' },
    { key: 'financial', label: '财务指标', sub: '财报基础数据', status: auxStatuses.financial, updateFn: (force) => updateFinancial(financialMissingCodes.length > 0 ? financialMissingCodes : undefined, force), loadingKey: 'financial' },
    { key: 'shareholder', label: '股东户数', sub: '披露日统计', status: auxStatuses.shareholder, updateFn: updateShareholder, loadingKey: 'shareholder' },
    { key: 'board', label: '个股板块', sub: '概念与行业板块', status: auxStatuses.board, updateFn: (force) => updateBoard(boardMissingCodes.length > 0 ? boardMissingCodes : undefined, force), loadingKey: 'board' },
  ];
  const auxPendingCount = auxItems.filter(i => i.status?.needs_update).length;
  const auxAnyLoading = auxItems.some(i => updateState[i.loadingKey] === 'loading');
  const updateAllAux = async () => {
    const toUpdate = auxItems.filter(i => i.status?.needs_update);
    await Promise.all(toUpdate.map(i => i.updateFn(auxForceMap[i.key] ?? false)));
  };

  const handleOpenAlertSettings = useCallback((code: string) => {
    const s = independentFavorites.find(x => x.code === code) || data.find(x => x.code === code);
    if (s) {
      setAlertStock(s);
      setAlertOpen(true);
      setOpenAlertError(null);
    } else {
      // 行内错误（与全站「失败：前缀 + 重试」范式一致），重试=按当前筛选重拉列表
      setOpenAlertError(`未找到股票 ${code}，列表可能已更新`);
    }
  }, [data, independentFavorites]);

  // 抽屉引用
  const drawerRef = useRef<HTMLDivElement>(null);

  // 合并股票数据和技术指标
  const stocksWithTechnical: DividendStockWithTechnical[] = useMemo(() => {
    return data.map(stock => ({
      ...stock,
      technical: technicalData.get(stock.code) || undefined,
    }));
  }, [data, technicalData]);

  // 搜索结果行：后端已按相关度排序，逐项补上技术指标（阈值外股票也有 M120/现价）
  const searchRows: DividendStockWithTechnical[] = useMemo(() => searchResults.map(stock => ({
    ...stock,
    technical: technicalData.get(stock.code) || undefined,
  })), [searchResults, technicalData]);

  // 按 tab + 搜索 + 收藏过滤显示数据（"只看收藏"仅在 all tab 生效）
  // 搜索优先级最高：命中的是完整收集池，股息率阈值不参与
  const displayData = useMemo(() => {
    if (activeTab === 'all' && searchActive) {
      return searchRows;
    }
    if (activeTab === 'all' && favOnly) {
      return independentFavorites;
    }
    return stocksWithTechnical;
  }, [searchRows, stocksWithTechnical, activeTab, favOnly, independentFavorites, searchActive]);

  // 搜索状态文案：仅在搜索中/出错时显示（idle 时占位符已说明用途，不重复）
  const searchStatus = searchError
    ? `搜索失败：${searchError}`
    : searchActive
      ? (searchLoading
        ? '正在匹配已收集股票…'
        : `在 ${totalCollected ?? '—'} 只已收集股票中匹配到 ${searchResults.length} 只`)
      : undefined;

  // 搜索无匹配：显示明确空状态（不做全市场搜索，也不触发采集）
  const showSearchEmptyState = activeTab === 'all'
    && searchActive
    && !searchLoading
    && searchResults.length === 0
    && !(favOnly && watchlist.total === 0);

  // 搜索空状态下的全主板市场联想：命中后可顺手加入池外自选股（加入才会触发采集）
  const marketSearch = useMarketSearch(activeTab === 'all' && showSearchEmptyState, searchKeyword, 8);
  const handleAddFromMarketSearch = useCallback(async (item: MarketSearchItem) => {
    try {
      const { rejects, job } = await customStocks.add([item.code], true);
      if (job) acceptCustomJob(job);
      if (rejects.length === 0) {
        showToast(`已受理自选股 ${item.code}${item.name ? `（${item.name}）` : ''}，正在后台采集基础数据`, 'success');
      } else {
        showToast(`${item.code}：${rejects[0].reason}`);
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : '添加失败，请稍后重试');
    }
  }, [customStocks, acceptCustomJob]);

  // 收藏跟踪 Tab：展示全部收藏（不限于已配置档位），现价链只依赖收藏代码。
  // 资料未回或缺失时用收藏 item 的名称占位，条目不消失（收藏独立于股息率筛选）。
  const favoriteCodes = useMemo(() => [...watchlist.codes], [watchlist.codes]);
  const { priceMap: alertPriceMap, lastUpdated: alertPriceUpdatedAt } = useRealtimePrices(favoriteCodes);

  // 处理弹框
  const handleOpenModal = useCallback((type: 'quarterly' | 'sector' | 'yearly' | 'volatility', stock: DividendStock) => {
    detailModal.open(type, stock);
  }, [detailModal]);

  // 处理对比
  const handleToggleCompare = useCallback((stock: DividendStock) => {
    compare.toggleStock(stock);
  }, [compare]);

  // 骨架屏
  if (loading && data.length === 0 && activeTab === 'all' && !favOnly) {
    return (
      <div className="container mx-auto px-8 lg:px-16 py-8 min-h-screen bg-paper">
        <div className="mb-6">
          <div className="h-8 bg-paper-card rounded w-48 mb-2 animate-pulse"></div>
          <div className="h-5 bg-paper-card rounded w-32 animate-pulse"></div>
        </div>
        <div className="bg-paper-card rounded-lg h-[500px] animate-pulse"></div>
      </div>
    );
  }


  return (
    // flex flex-col + 面板区 flex-1：三个 tab 的面板共享同一弹性高度，
    // 短内容 tab（档位监控/选股关注）页面总高度稳定为一屏，切换 tab 不跳动。
    <div className="container mx-auto px-8 lg:px-16 py-8 min-h-screen bg-paper flex flex-col">
      {/* 头部导航 */}
      <div className="mb-6">
        <div className="grid grid-cols-[minmax(0,1fr)_auto_auto] items-start gap-2">
          <div>
            <Link href="/" className="text-ink-muted hover:text-ink-strong transition-colors">
              ← 返回首页
            </Link>
            <h1 className="text-4xl font-bold mt-4 text-ink">股息率</h1>
            <p className="text-ink-muted mt-1 flex flex-wrap items-baseline gap-x-2">
              {/* 只看收藏态副标题读收藏事实（与表格同源 watchlist），不再宣读被绕过的股息率阈值 */}
              {activeTab === 'all' && favOnly
                ? `只看收藏：${watchlist.total} 只`
                : activeTab === 'all' && appliedFilter.source === 'custom'
                  ? `自选池 ${total} 只股票（不限股息率）${appliedFilter.exchange ? `（${appliedFilter.exchange}）` : ''}`
                  : activeTab === 'all' && totalCollected !== null
                    ? `共收集 ${totalCollected} 只股票，其中 ${total} 只 3年股息率 ≥ ${appliedFilter.min_yield}%${appliedFilter.exchange ? `（${appliedFilter.exchange}）` : ''}`
                    : activeTab === 'all'
                    ? `共 ${total} 只股票 | 3年股息率 ≥ ${appliedFilter.min_yield}%`
                    : activeTab === 'alerts'
                      ? `已收藏 ${watchlist.total} 只${alertsConfiguredCount !== null ? `，其中 ${alertsConfiguredCount} 只配置了估值档位监控` : '，可配置估值档位跟踪监控'}`
                      : '按分红与经营质量筛选，收藏后持续关注'}
              {dataUpdatedAt && (
                <span className="text-xs text-ink-soft" title="基础数据（股息率 CSV）最近一次更新时间">
                  · 数据更新于 {formatDataUpdatedAt(dataUpdatedAt)}
                </span>
              )}
            </p>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setDataUpdateOpen(true)}
              className="flex items-center gap-2 rounded border border-rule-strong bg-paper-card px-3.5 py-2 text-sm font-medium text-ink transition-colors hover:border-accent hover:text-accent"
            >
              <svg className="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" /></svg>
              数据更新
            </button>
            <DataUpdateDrawer
              isOpen={dataUpdateOpen}
              onClose={() => setDataUpdateOpen(false)}
              onOpenScheduler={() => setSchedulerOpen(true)}
            >
            <div className="space-y-4">
            <p className="pt-1 text-xs font-semibold tracking-wide text-ink-muted">更新任务</p>
            <div className="rounded-lg border border-rule bg-paper-card divide-y divide-rule">
            <div className="flex items-center gap-3 px-3 py-2.5">
              <div className="flex-1 min-w-0">
                <div className="text-[13px] font-medium text-ink">红利指数持仓</div>
                <div className="mt-0.5 text-[11px] text-ink-muted">指数成分股持仓 CSV 覆盖度</div>
              </div>
              <div ref={indexPopoverRef} className="flex-shrink-0">
                <IndexStatusPopover
                  results={indexResults}
                  holdingsStatus={holdingsStatus}
                  refreshing={indexRefreshing}
                  onRetry={refreshIndexHoldings}
                  open={indexPopoverOpen}
                  onToggle={() => setIndexPopoverOpen(!indexPopoverOpen)}
                  onClose={() => setIndexPopoverOpen(false)}
                />
              </div>
            </div>

            <UpdateTaskRow
              label="股息率"
              tone={updateState.dividend === 'loading'
                ? 'loading'
                : updateState.dividend === 'success' && updateState.dividend_failed_count !== undefined
                  ? (updateState.dividend_failed_count > 0 ? 'pending' : 'ok')
                  : dividendNeedsUpdate ? 'pending' : 'ok'}
              sub={
                updateState.dividend === 'loading' ? (
                  <span className="text-blue-400">刷新中…</span>
                ) : updateState.dividend === 'success' && updateState.dividend_failed_count !== undefined ? (
                  updateState.dividend_failed_count > 0 ? (
                    <span className="text-bad">完成 {updateState.dividend_completed_count} 条，失败 {updateState.dividend_failed_count} 条</span>
                  ) : (
                    <span className="text-green-400">已是最新</span>
                  )
                ) : dividendNeedsUpdate ? (
                  updateState.dividend_target_count ? (
                    <span className="text-warn-deep">待完成 {updateState.dividend_target_count - (updateState.dividend_completed_count || 0)}/{updateState.dividend_target_count}</span>
                  ) : (
                    <span className="text-warn-deep">本月数据待更新</span>
                  )
                ) : (
                  <span className="text-green-400">已是最新</span>
                )
              }
              actionLabel={updateState.dividend === 'loading' ? '更新中' : '更新'}
              onAction={updateDividend}
              actionDisabled={!dividendNeedsUpdate || updateState.dividend === 'loading'}
            />

            <UpdateTaskRow
              label="辅助数据"
              tone={auxAnyLoading ? 'loading' : auxPendingCount > 0 ? 'pending' : 'ok'}
              sub={
                auxAnyLoading ? (
                  <span className="text-blue-400">更新中…</span>
                ) : auxPendingCount > 0 ? (
                  <span className="text-warn-deep">{auxPendingCount} 项待更新</span>
                ) : (
                  <span className="text-green-400">全部最新</span>
                )
              }
              actionLabel={auxAnyLoading ? '更新中' : auxPendingCount > 0 ? '全部更新' : '更新'}
              onAction={updateAllAux}
              actionDisabled={auxAnyLoading || auxPendingCount === 0}
              onToggle={() => setAuxOpen(!auxOpen)}
              expanded={auxOpen}
            >
              <div>
                {auxItems.map(item => {
                                  const isLoading = updateState[item.loadingKey] === 'loading';
                                  const daysAgo = item.status?.days_since_update != null ? item.status.days_since_update : null;
                                  const isCurrent = !isLoading && !item.status?.needs_update;
                                  const rowForce = auxForceMap[item.key] ?? false;
                                  return (
                                    <div
                                      key={item.key}
                                      className={`
                                        relative flex items-center gap-3 px-3.5 pl-[13px] py-2.5
                                        border-b border-rule last:border-b-0
                                        border-l-[3px] transition-colors
                                        ${isLoading ? 'border-l-info bg-paper-card' :
                                          isCurrent ? 'border-l-good hover:bg-paper-tint' : 'border-l-amber-400 hover:bg-paper-tint'}
                                      `}
                                    >
                                      <div className="flex-1 min-w-0">
                                        <div className="flex items-center gap-2 mb-0.5">
                                          <span className="font-medium text-ink text-[13px]">{item.label}</span>
                                          {isLoading ? (
                                            <span className="text-[11px] font-mono text-blue-400 inline-flex items-center gap-1">
                                              <span className="w-2.5 h-2.5 border-[1.5px] border-blue-400 border-t-transparent rounded-full animate-spin" />
                                              拉取中
                                            </span>
                                          ) : (
                                            <span className={`text-[11px] font-mono ${isCurrent ? 'text-emerald-400' : 'text-warn-deep'}`}>
                                              {daysAgo != null ? `${daysAgo} 天前` : '从未更新'}
                                            </span>
                                          )}
                                        </div>
                                        <div className="text-[11px] text-ink-muted">
                                          {item.sub}
                                          {item.status?.quarter ? ` · ${item.status.quarter}` : ''}
                                        </div>
                                        {item.key === 'financial' && <RefreshJobProgress job={refreshJobs.jobs.financial} error={refreshJobs.errors.financial} onRetry={codes => { void updateFinancial(codes, true); }} />}
                                        {isLoading && (
                                          <div className="absolute bottom-0 left-0 right-0 h-[2px] overflow-hidden">
                                            <div
                                              className="h-full bg-gradient-to-r from-blue-400 to-indigo-500"
                                              style={{
                                                width: '40%',
                                                animation: 'indeterminate 1.5s ease-in-out infinite',
                                              }}
                                            />
                                          </div>
                                        )}
                                      </div>
                                      <div className="flex items-center gap-1.5 flex-shrink-0">
                                        <label
                                          className={`
                                            flex items-center gap-1 text-xs uppercase tracking-wider font-mono font-medium
                                            px-1.5 py-0.5 rounded border cursor-pointer select-none transition-colors
                                            ${rowForce
                                              ? 'text-warn-deep bg-warn-tint border-amber-400/30'
                                              : 'text-gray-500 border-transparent hover:text-gray-400 hover:bg-paper-deep'
                                            }
                                          `}
                                          title="强制覆盖（绕过 90 天节流）"
                                        >
                                          <input
                                            type="checkbox"
                                            checked={rowForce}
                                            onChange={e => {
                                              // 危险开关二次确认：一勾就绕过 90 天节流全量重采，误触成本高
                                              if (e.target.checked && !window.confirm(`将跳过 90 天限制重新采集「${item.label}」，确认开启强制？`)) {
                                                e.target.checked = false;
                                                return;
                                              }
                                              setAuxForceMap(prev => ({ ...prev, [item.key]: e.target.checked }));
                                            }}
                                            className="hidden"
                                          />
                                          <span className={`w-2.5 h-2.5 border border-current rounded-sm flex items-center justify-center ${rowForce ? 'bg-amber-400' : ''}`}>
                                            {rowForce && <span className="text-[8px] text-black font-bold leading-none">✓</span>}
                                          </span>
                                          强制
                                        </label>
                                        <button
                                          disabled={isLoading}
                                          onClick={() => item.updateFn(rowForce)}
                                          className={`
                                            text-[11px] font-medium px-2.5 py-1 rounded border transition-colors
                                            ${isLoading
                                              ? 'border-rule text-ink-soft cursor-not-allowed'
                                              : 'border-rule-strong text-ink hover:bg-accent hover:border-accent hover:text-white'
                                            }
                                          `}
                                        >
                                          {isLoading ? '更新中' : '更新'}
                                        </button>
                                      </div>
                                    </div>
                                  );
                })}
              </div>
            </UpdateTaskRow>

            <RefreshJobProgress job={refreshJobs.jobs.m120} error={refreshJobs.errors.m120} onRetry={codes => { void updateM120(codes); }} />
            <UpdateTaskRow
              label="M120 均线"
              tone={updateState.m120 === 'loading' ? 'loading' : m120NeedsUpdate ? 'pending' : 'ok'}
              sub={
                updateState.m120 === 'loading' ? (
                  <span className="text-blue-400">刷新中…</span>
                ) : m120NeedsUpdate ? (
                  <span className="text-warn-deep">有缺失数据</span>
                ) : (
                  <span className="text-green-400">已是最新</span>
                )
              }
              actionLabel={updateState.m120 === 'loading' ? '更新中' : '更新'}
              onAction={() => {
                // 优先传 missing_codes（增量补缺），没有缺失才传全集
                const codesToUpdate = m120MissingCodes.length > 0 ? m120MissingCodes : stockCodes;
                void updateM120(codesToUpdate);
              }}
              actionDisabled={!m120NeedsUpdate || updateState.m120 === 'loading'}
            />

            <UpdateTaskRow
              label="实时价格"
              tone={updateState.realtime === 'loading' ? 'loading' : 'idle'}
              sub={
                updateState.realtime === 'loading' ? (
                  <span className="text-blue-400">拉取中…</span>
                ) : (
                  '每日更新一次'
                )
              }
              actionLabel={updateState.realtime === 'loading' ? '更新中' : '更新'}
              onAction={() => {
                updateRealtimeInfo(stockCodes);
                setRefreshKey(k => k + 1);
              }}
              actionDisabled={updateState.realtime === 'loading'}
            />
            </div>

            <CustomStocksDrawerSection
              items={customStocks.items}
              loading={customStocks.loading}
              error={customStocks.error}
              onRetryOne={(code) => {
                void customStocks.refreshIngest([code]).then(job => { if (job) acceptCustomJob(job); });
              }}
              onRemove={(code) => { void customStocks.remove(code); }}
              onOpenAdd={() => setAddModalOpen(true)}
            />

            <AgentBatchDoc />
            </div>
            </DataUpdateDrawer>
          </div>

          <div className="flex items-center gap-2">
            <div
              className="relative"
              onMouseLeave={() => setExportOpen(false)}
            >
              <button
                onClick={() => setExportOpen(!exportOpen)}
                onKeyDown={(e) => { if (e.key === 'Escape') setExportOpen(false); }}
                aria-haspopup="menu"
                aria-expanded={exportOpen}
                className="flex items-center gap-2 rounded border border-rule-strong bg-paper-card px-3.5 py-2 text-sm font-medium text-ink transition-colors hover:border-accent hover:text-accent"
              >
                <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-4l-4 4m0 0l-4-4m4 4V4" />
                </svg>
                导出
                <svg className={`w-3 h-3 transition-transform ${exportOpen ? 'rotate-180' : ''}`} fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
                </svg>
              </button>
              {exportOpen && (
                <div role="menu" className="absolute right-0 mt-1 bg-paper-card border border-rule rounded-lg shadow-lg z-50 min-w-[200px] overflow-hidden">
                  <button
                    role="menuitem"
                    onClick={() => downloadReport('a4')}
                    className="block w-full text-left px-4 py-2 text-sm text-ink hover:bg-paper-tint first:rounded-t"
                  >
                    <div className="font-medium">A4 一图版（横版）</div>
                  </button>
                  <button
                    role="menuitem"
                    onClick={() => downloadReport('carousel')}
                    className="block w-full text-left px-4 py-2 text-sm text-ink hover:bg-paper-tint border-t border-rule"
                  >
                    <div className="font-medium">手机竖版（轮播）</div>
                  </button>
                  <button
                    role="menuitem"
                    onClick={downloadCsv}
                    className="block w-full text-left px-4 py-2 text-sm text-ink hover:bg-paper-tint border-t border-rule"
                  >
                    <div className="font-medium">CSV 表格</div>
                  </button>
                  {exportError && (
                    <p role="alert" className="px-4 py-2 text-xs text-bad-deep bg-bad-tint border-t border-bad">{exportError}</p>
                  )}
                </div>
              )}
            </div>
          </div>
        </div>
        {/* 阅读入口只在选股关注视图出现（与评级队列同排）；全部/档位监控不占独立高度。 */}
      </div>

      {/* 错误提示：浅底深字（down 系语义色，AA 对比度）+ 重试 */}
      {error && (
        <div role="alert" className="mb-4 bg-bad-tint border border-bad px-4 py-3 rounded flex items-center justify-between gap-3">
          <span className="text-bad-deep text-sm">加载失败：{error}</span>
          <button
            type="button"
            onClick={() => {
              refetch({ min_yield: appliedFilter.min_yield, exchange: appliedFilter.exchange || undefined });
              setRefreshKey(k => k + 1);
            }}
            className="shrink-0 px-3 py-1.5 rounded text-sm font-medium bg-bad text-white hover:opacity-90 transition-opacity"
          >
            重试
          </button>
        </div>
      )}

      {/* 更新状态提示 */}
      {updateState.message && (
        <div className="mb-4 bg-info-tint border border-info px-4 py-3 rounded">
          <span className="text-info text-sm">{updateState.message}</span>
        </div>
      )}

      {/* 池外自选股：采集进度 + 动作行内提示 */}
      <CustomIngestProgress
        job={refreshJobs.jobs.custom_ingest}
        onRetry={(codes) => {
          void customStocks.refreshIngest(codes).then(job => { if (job) acceptCustomJob(job); });
        }}
      />
      {customStocks.notice && (
        <div className="mb-4 bg-info-tint border border-info px-4 py-3 rounded flex items-center justify-between gap-3">
          <span className="text-info text-sm">{customStocks.notice}</span>
          <button
            type="button"
            onClick={customStocks.clearNotice}
            className="shrink-0 text-info text-sm hover:text-accent-deep"
            aria-label="关闭提示"
          >
            ✕
          </button>
        </div>
      )}

      {/* Tab 切换：全部 / 收藏跟踪 / 选股关注（只看收藏 toggle 在「全部」筛选面板行内，不属于视图切换）
          方向键切换：标准 tab pattern——ArrowLeft/ArrowRight/Up/Down 在三个 tab 间移动并激活 */}
      <div
        className="flex border-b border-rule mb-4 items-center"
        role="tablist"
        aria-label="视图切换"
        onKeyDown={(e) => {
          if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key)) return;
          const order = ['all', 'alerts', 'screening'] as const;
          const idx = order.indexOf(activeTab);
          const next = e.key === 'ArrowLeft' || e.key === 'ArrowUp'
            ? order[(idx + order.length - 1) % order.length]
            : order[(idx + 1) % order.length];
          e.preventDefault();
          handleTabChange(next);
          document.querySelector<HTMLElement>(`[role="tab"][data-tab="${next}"]`)?.focus();
        }}
      >
        <button
          role="tab"
          id="tab-all"
          data-tab="all"
          aria-selected={activeTab === 'all'}
          aria-controls="tabpanel-all"
          tabIndex={activeTab === 'all' ? 0 : -1}
          onClick={() => handleTabChange('all')}
          title="按 1 快速切换"
          className={`px-4 py-2 text-sm font-medium border-b-2 transition-colors ${
            activeTab === 'all'
              ? 'border-accent text-accent-deep'
              : 'border-transparent text-ink-muted hover:text-ink'
          }`}
        >
          全部
          <span className="ml-2 text-xs bg-paper-deep text-ink px-1.5 py-0.5 rounded tabular-nums">{activeTab === 'all' ? stocksWithTechnical.length : (totalCollected ?? '')}</span>
        </button>
        <button
          role="tab"
          id="tab-alerts"
          data-tab="alerts"
          aria-selected={activeTab === 'alerts'}
          aria-controls="tabpanel-alerts"
          tabIndex={activeTab === 'alerts' ? 0 : -1}
          onClick={() => handleTabChange('alerts')}
          title="按 2 快速切换"
          className={`px-4 py-2 text-sm font-medium border-b-2 transition-colors flex items-center gap-1.5 ${
            activeTab === 'alerts'
              ? 'border-accent text-accent-deep'
              : 'border-transparent text-ink-muted hover:text-ink'
          }`}
        >
          <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M11.049 2.927c.3-.921 1.603-.921 1.902 0l1.519 4.674a1 1 0 00.95.69h4.915c.969 0 1.371 1.24.588 1.81l-3.976 2.888a1 1 0 00-.363 1.118l1.518 4.674c.3.922-.755 1.688-1.538 1.118l-3.976-2.888a1 1 0 00-1.176 0l-3.976 2.888c-.783.57-1.838-.196-1.538-1.118l1.518-4.674a1 1 0 00-.363-1.118l-3.976-2.888c-.783-.57-.38-1.81.588-1.81h4.914a1 1 0 00.951-.69l1.518-4.674z" />
          </svg>
          收藏跟踪
          <span className="ml-1 text-xs bg-paper-deep text-ink px-1.5 py-0.5 rounded tabular-nums">{watchlist.total}</span>
        </button>
        <button role="tab" id="tab-screening" data-tab="screening" aria-selected={activeTab === 'screening'} aria-controls="tabpanel-screening" tabIndex={activeTab === 'screening' ? 0 : -1} onClick={() => handleTabChange('screening')} title="按 3 快速切换" className={`px-4 py-2 text-sm font-medium border-b-2 transition-colors ${activeTab === 'screening' ? 'border-accent text-accent-deep' : 'border-transparent text-ink-muted hover:text-ink'}`}>选股关注</button>
        {/* 快捷键集中提示：放 tab 栏右缘，比每个 tab 挂 kbd 徽章更不易与计数徽章撞车 */}
        <span aria-hidden="true" className="ml-auto hidden sm:inline text-[11px] text-ink-soft select-none">1 / 2 / 3 切换视图</span>
      </div>

      {/* 三个 tab 的面板区：flex-1 撑满首屏剩余高度，短内容 tab 页面高度一致 */}
      <div className="flex-1" id={`tabpanel-${activeTab}`} role="tabpanel" aria-labelledby={`tab-${activeTab}`}>
      {/* 点「档位」但股票不在当前列表：行内提示 + 重试（替代原生 alert()） */}
      {openAlertError && (
        <div role="alert" className="mb-4 bg-bad-tint border border-bad px-4 py-3 rounded flex items-center justify-between gap-3">
          <span className="text-bad-deep text-sm">{openAlertError}，请刷新页面后重试</span>
          <button
            type="button"
            onClick={() => {
              setOpenAlertError(null);
              refetch({ min_yield: appliedFilter.min_yield, exchange: appliedFilter.exchange || undefined });
              setRefreshKey(k => k + 1);
            }}
            className="shrink-0 px-3 py-1.5 rounded text-sm font-medium bg-bad text-white hover:opacity-90 transition-opacity"
          >
            重试
          </button>
        </div>
      )}
      {/* 「全部」tab 顶部面板：股票搜索 + 筛选条件（与「选股关注」筛选表单同层同位置）。
          搜索覆盖完整收集池（不受股息率阈值限制）；交易所/股息率筛选在只看收藏模式下不显示。 */}
      {activeTab === 'all' && (
        <div className="mb-4 rounded-xl border border-rule bg-paper-card p-4 space-y-3">
          <StockSearchBar
            value={searchInput}
            onChange={setSearchInput}
            loading={searchActive && searchLoading}
            status={searchStatus}
          />
          <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
            {/* 只看收藏 toggle：放在筛选行而非 tablist（读屏不再读成第 4 个 tab） */}
            <button
              onClick={handleToggleFav}
              aria-pressed={favOnly}
              className={`px-3 py-1.5 text-sm rounded-md flex items-center gap-1.5 border transition-colors h-[34px] focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 ${
                favOnly
                  ? 'bg-yellow-500/15 text-warn-deep border-yellow-500/50'
                  : 'text-ink-muted hover:text-warn-deep border-transparent hover:border-yellow-500/40 hover:bg-yellow-500/10'
              }`}
            >
              <StarIconOutline className="w-4 h-4" />
              只看收藏
              <span className="text-xs bg-paper-deep text-ink px-1.5 py-0.5 rounded tabular-nums">{watchlist.total}</span>
            </button>
            {!favOnly && (
              <>
                <label htmlFor="filter-source" className="text-sm text-ink-muted ml-1">来源</label>
                <select
                  id="filter-source"
                  value={sourceFilter}
                  onChange={(e) => handleSourceChange(e.target.value === '' ? '' : (e.target.value as 'index' | 'custom'))}
                  className="bg-paper text-ink border border-rule-strong rounded px-3 py-1.5 text-sm focus:outline-none focus:border-accent focus:ring-2 focus:ring-accent/20 transition-colors"
                >
                  <option value="">全部</option>
                  <option value="index">红利池</option>
                  <option value="custom">自选池</option>
                </select>
                <label htmlFor="filter-exchange" className="text-sm text-ink-muted ml-1">交易所</label>
                <select
                  id="filter-exchange"
                  value={exchangeFilter}
                  onChange={(e) => setExchangeFilter(e.target.value)}
                  className="bg-paper text-ink border border-rule-strong rounded px-3 py-1.5 text-sm focus:outline-none focus:border-accent focus:ring-2 focus:ring-accent/20 transition-colors"
                >
                  <option value="">全部</option>
                  <option value="沪市主板">沪市主板</option>
                  <option value="深市主板">深市主板</option>
                </select>
                <label htmlFor="filter-min-yield" className="text-sm text-ink-muted ml-2">股息率≥</label>
                <input
                  id="filter-min-yield"
                  type="number"
                  value={minYieldInput}
                  onChange={(e) => setMinYieldInput(e.target.value)}
                  className="bg-paper text-ink border border-rule-strong rounded px-3 py-1.5 text-sm w-20 focus:outline-none focus:border-accent focus:ring-2 focus:ring-accent/20 transition-colors"
                  placeholder="3.5"
                  min="0"
                  step="0.1"
                />
                <span className="text-sm text-ink-muted">%</span>
                {loading && (
                  <span className="text-xs text-ink-muted">查询中…</span>
                )}
              </>
            )}
            <button
              type="button"
              onClick={() => setAddModalOpen(true)}
              className="ml-auto px-3 py-1.5 text-sm rounded-md border border-rule-strong text-ink hover:border-accent hover:text-accent transition-colors h-[34px]"
            >
              + 添加自选股
            </button>
          </div>
        </div>
      )}
      {activeTab === 'all' && favOnly && favoriteLoadError && <p role="alert" className="mb-3 text-red-600">收藏资料加载失败：{favoriteLoadError}，暂显示已有资料。</p>}
      {/* 只看收藏 空状态（搜索中不显示：搜索有自己的空状态文案） */}
      {activeTab === 'all' && favOnly && !searchActive && displayData.length === 0 && !loading && (
        <div className="bg-paper-card rounded-lg p-12 text-center">
          <StarIconOutline className="w-12 h-12 mx-auto mb-3 text-gray-500" />
          <p className="text-gray-400 mb-4">
            {watchlist.total === 0 ? '还没有收藏的股票，在列表里点星标添加' : '收藏资料加载中'}
          </p>
          <button
            onClick={handleToggleFav}
            className="text-blue-400 hover:underline text-sm"
          >
            查看全部 →
          </button>
        </div>
      )}

      {/* 搜索无匹配 空状态：明确说明只覆盖已收集股票，不做全市场搜索也不触发采集 */}
      {showSearchEmptyState && (
        <div className="bg-paper-card rounded-lg p-12 text-center">
          <MagnifyingGlassIcon className="w-12 h-12 mx-auto mb-3 text-gray-500" />
          <h2 className="text-xl font-semibold text-ink mb-2">
            {searchError ? '股票搜索失败' : '没有找到匹配的已收集股票'}
          </h2>
          <p className="text-ink-muted mb-4">
            {searchError
              ? `请稍后重试：${searchError}`
              : favOnly
                ? `收藏中没有匹配「${searchKeyword}」的股票`
                : `搜索只覆盖已收集的 ${totalCollected ?? '—'} 只股票；未收集的股票不会出现在这里，也不会触发采集。`}
          </p>
          <button
            onClick={() => setSearchInput('')}
            className="text-blue-400 hover:underline text-sm"
          >
            清除搜索 →
          </button>
          {/* 全主板联想：已收集池没有的股票在这里出现，加入自选池后才会触发采集 */}
          {(marketSearch.loading || marketSearch.error || marketSearch.results.length > 0) && (
            <div className="mt-6 pt-6 border-t border-rule max-w-xl mx-auto text-left">
              <p className="text-sm text-ink-muted mb-2">
                全主板联想——下面的股票未收集，可加入池外自选股（加入后自动补齐基础数据）
              </p>
              {marketSearch.loading && <p className="text-xs text-ink-muted py-2">正在检索全主板…</p>}
              {marketSearch.error && <p className="text-xs text-bad py-2">联想失败：{marketSearch.error}</p>}
              <ul className="divide-y divide-rule/40 rounded-md border border-rule">
                {marketSearch.results.map(item => (
                  <li key={item.code} className="flex items-center gap-2 px-3 py-2 text-sm">
                    <span className="font-mono text-xs text-ink-muted w-14 shrink-0">{item.code}</span>
                    <span className={`flex-1 truncate min-w-0 ${item.supported ? 'text-ink' : 'text-ink-muted'}`}>
                      {item.name || '—'}
                      {item.exchange && <span className="ml-1 text-xs text-ink-soft">{item.exchange}</span>}
                      {item.industry && <span className="ml-1 text-xs text-ink-soft">{item.industry}</span>}
                    </span>
                    {item.pe != null && <span className="text-xs text-ink-soft tabular-nums shrink-0">PE {item.pe}</span>}
                    {item.is_custom && <span className="text-xs text-ink-soft shrink-0">已在自选</span>}
                    {!item.is_custom && item.in_pool && <span className="text-xs text-ink-soft shrink-0">已在池内</span>}
                    {!item.supported && (
                      <span className="text-xs text-ink-soft shrink-0" title={item.unsupported_reason ?? ''}>暂不支持</span>
                    )}
                    <button
                      type="button"
                      disabled={!item.supported || item.is_custom || item.in_pool}
                      onClick={() => void handleAddFromMarketSearch(item)}
                      className="shrink-0 px-2 py-1 text-xs rounded border border-rule text-ink-muted hover:border-accent hover:text-accent disabled:opacity-30 disabled:cursor-not-allowed transition-colors"
                    >
                      + 加入自选
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}

      {/* 搜索加载中：占位骨架（避免旧列表突然清空后闪空表） */}
      {searchActive && searchLoading && searchResults.length === 0 && (
        <div className="bg-paper-card rounded-lg h-40 animate-pulse" />
      )}

      {/* 表格 - 使用 refreshKey 作为 key 强制刷新；all+favOnly 用过滤后的 displayData */}
      {activeTab === 'screening' ? <ScreeningTab watchlist={watchlist} refreshRevision={refreshJobs.revision} sourceQuery={searchParams.toString()} /> : activeTab === 'alerts' ? (
        <FavoritesTrackingTab
          watchlist={watchlist}
          stocks={independentFavorites}
          alertsStatus={alertsStatus}
          priceMap={alertPriceMap}
          priceUpdatedAt={alertPriceUpdatedAt}
          onOpenAlertSettings={handleOpenAlertSettings}
          onOpenAddCustom={() => setAddModalOpen(true)}
          sourceQuery={searchParams.toString()}
        />
      ) : (
        !(activeTab === 'all' && favOnly && displayData.length === 0)
        && !showSearchEmptyState
        && !(searchActive && searchLoading && searchResults.length === 0) && (
          <DividendTable
            key={refreshKey}
            data={displayData}
            technicalData={technicalData}
            onOpenModal={handleOpenModal}
            selectedStockCodes={compare.selectedStocks.map(s => s.code)}
            maxSelect={MAX_COMPARE_SELECT}
            onToggleCompare={handleToggleCompare}
            watchlist={watchlist.codes}
            onToggleWatchlist={watchlist.toggle}
            alertStatusItems={alertsStatus.alertMap}
            onOpenAlertSettings={handleOpenAlertSettings}
          />
        )
      )}
      </div>

      {/* 详情弹框 */}
      <DetailModal
        isOpen={detailModal.isOpen}
        onClose={detailModal.close}
        type={detailModal.modalType}
        stock={detailModal.stock}
      />

      {/* 档位设置弹框 */}
      <AlertSettingsModal
        isOpen={alertOpen}
        onClose={() => setAlertOpen(false)}
        stock={alertStock}
        technical={alertStock
          ? (technicalData.get(alertStock.code) ?? priceToTechnical(alertPriceMap.get(alertStock.code)))
          : null}
        currentConfig={alertStock ? buildCurrentConfig(alertsStatus.alertMap.get(alertStock.code)) : null}
        currentUpdatedAt={alertStock ? alertsStatus.alertMap.get(alertStock.code)?.updated_at ?? null : null}
        onSubmit={async (code, body) => {
          await alertsStatus.setAlerts(code, body);
        }}
        onClear={async (code) => {
          await alertsStatus.clearAlerts(code);
        }}
      />

      {/* 定时任务管理弹框 */}
      <SchedulerSettingsModal
        isOpen={schedulerOpen}
        onClose={() => setSchedulerOpen(false)}
      />

      {/* 添加池外自选股弹框：提交走 customStocks.add，返回的采集任务立即纳入轮询 */}
      <AddCustomStockModal
        isOpen={addModalOpen}
        onClose={() => setAddModalOpen(false)}
        onAdd={async (codes, alsoFavorite) => {
          const { rejects, job } = await customStocks.add(codes, alsoFavorite);
          if (job) acceptCustomJob(job);
          return rejects;
        }}
        existingCodes={customStockCodes}
      />

      {/* 对比浮动栏 */}
      <CompareFloatingBar
        selectedCount={compare.selectedStocks.length}
        selectedStocks={compare.selectedStocks}
        maxSelect={MAX_COMPARE_SELECT}
        onOpenCompare={compare.openDrawer}
        onClear={compare.clearSelection}
        isVisible={compare.selectedStocks.length > 0}
      />

      {/* 对比抽屉 */}
      <CompareDrawer
        isOpen={compare.isDrawerOpen}
        onClose={compare.closeDrawer}
        stocks={compare.selectedStocks.map(stock => ({
          ...stock,
          technical: technicalData.get(stock.code) || undefined,
        }))}
        onRemove={compare.removeStock}
        drawerRef={drawerRef}
      />

      {/* 全局 toast（收藏/档位写操作失败提示，替代原生 alert） */}
      <ToastHost />
    </div>
  );
}
