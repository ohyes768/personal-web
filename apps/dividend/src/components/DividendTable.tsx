/**
 * 股息率表格组件
 */
'use client';

import { Button } from './shared-ui/Button';
import { ChevronUpIcon, ChevronDownIcon, ChevronUpDownIcon, StarIcon as StarIconOutline, BellIcon, ScaleIcon, CalendarDaysIcon, BanknotesIcon, Square3Stack3DIcon, ArrowTrendingUpIcon } from '@heroicons/react/24/outline';
import { StarIcon as StarIconSolid } from '@heroicons/react/24/solid';
import { useState, useMemo, useEffect, useRef, useCallback, forwardRef } from 'react';
import { createPortal } from 'react-dom';
import type { DividendStock, TechnicalIndicators, AlertStatusItem, LevelKey } from '@/lib/types';
import { LEVEL_META } from '@/lib/types';

type SortField = 'avg_yield_3y' | 'realtime_yield' | 'm120' | 'shareholder_count' | 'roe' | 'cagr_3y';
type SortOrder = 'asc' | 'desc';

const formatValue = (value: number | null | undefined): string => {
  if (value === null || value === undefined) return '-';
  return value.toFixed(2);
};

/**
 * 格式化实时股息率
 */
const formatRealtimeYield = (dividend2025: number | null | undefined, realtime: number | null | undefined): string => {
  if (!dividend2025 || !realtime) return '-';
  const yield_pct = dividend2025 / realtime * 100;
  return yield_pct.toFixed(2) + '%';
};

/**
 * 计算实时股息率数值（用于排序）
 */
const calcRealtimeYieldValue = (dividend2025: number | null | undefined, realtime: number | null | undefined): number => {
  if (!dividend2025 || !realtime) return 0;
  return dividend2025 / realtime * 100;
};

/**
 * 格式化实时股息率TTM
 */
const formatYieldTtm = (technical: TechnicalIndicators | null): string => {
  if (!technical || technical.yield_ttm === null || technical.yield_ttm === undefined) return '-';
  return technical.yield_ttm.toFixed(2) + '%';
};

/**
 * 最新季度扣非数据所属报告期（如 "2026Q2"），老数据无该字段时回退 "最新季度"
 */
const latestQuarterLabel = (stock: DividendStock): string =>
  stock.latest_quarter_label || '最新季度';

/**
 * 去年同期报告期标签（"2026Q2" → "2025Q2"），用于同比副标题
 */
const prevYearQuarterLabel = (label: string): string =>
  label.replace(/\d{4}/, (y) => String(Number(y) - 1));

/**
 * 行业文字截断：超过 max 字则显示前 max 字 + 省略号
 * 用于"行业"列节省列宽（申万三级常 7-12 字，超过 w-28 列宽）
 */
const truncateIndustry = (text: string, max = 5): string =>
  text.length > max ? text.slice(0, max) + '…' : text;

/**
 * 格式化 M120 列
 */
const formatM120 = (technical: TechnicalIndicators | null): string => {
  if (!technical || !technical.m120) {
    return '-';
  }
  return formatValue(technical.m120);
};

/**
 * 格式化股东户数（转换为万单位）
 */
const formatShareholderCount = (count: number | null | undefined): string => {
  if (count === null || count === undefined) return '-';
  return (count / 10000).toFixed(1) + '万';
};

/**
 * 格式化 扣非净利润(元) → 亿元
 */
const formatYi = (value: number | null | undefined): string => {
  if (value === null || value === undefined) return '-';
  return (value / 1e8).toFixed(2) + '亿';
};

/**
 * 格式化 昨日/M120 列
 */
const formatPriceDeviation = (technical: TechnicalIndicators | null): {
  closeText: string;
  closeDev: { str: string; cls: string };
  realtimeText: string;
  realtimeDev: { str: string; cls: string };
} => {
  if (!technical || !technical.m120) {
    return { closeText: '-', closeDev: { str: '-', cls: '' }, realtimeText: '-', realtimeDev: { str: '-', cls: '' } };
  }

  const close = technical.close !== null && technical.close !== undefined ? formatValue(technical.close) : '-';

  // 昨日收盘相对 M120 的带符号偏差（+1.8% = 高于均线 1.8%；负=低于），一眼可解码。
  // 颜色阈值与旧比值口径等价：<0.90 ↔ -10%、>1.10 ↔ +10%。
  const formatDeviation = (price: number | null | undefined, m120: number): { str: string; cls: string } => {
    if (price === null || price === undefined || !m120) return { str: '-', cls: '' };
    const dev = (price / m120 - 1) * 100;
    const sign = dev > 0 ? '+' : '';
    let cls = '';
    if (dev < -10) cls = 'text-green-400';
    else if (dev > 10) cls = 'text-red-500';
    return { str: `${sign}${dev.toFixed(1)}%`, cls };
  };
  const dev = formatDeviation(technical.close, technical.m120);
  const ratioStr = dev.str;
  const ratioClass = dev.cls;

  const closeText = `昨日：${close}`;

  // 实时数据（从CSV获取）
  const realtimeClose = technical.realtime !== null && technical.realtime !== undefined
    ? formatValue(technical.realtime)
    : '-';

  const realtimeDev = formatDeviation(technical.realtime, technical.m120);
  const realtimeRatioStr = realtimeDev.str;
  const realtimeRatioClass = realtimeDev.cls;

  const realtimeText = `实时：${realtimeClose}`;

  return { closeText, closeDev: dev, realtimeText, realtimeDev: realtimeDev };
};

export interface DividendTableProps {
  data: DividendStock[];
  technicalData: Map<string, TechnicalIndicators>;
  onOpenModal: (type: 'quarterly' | 'sector' | 'yearly' | 'volatility', stock: DividendStock) => void;
  selectedStockCodes: string[];
  maxSelect: number;
  onToggleCompare: (stock: DividendStock) => void;
  /** 已收藏的股票代码 Set（O(1) 查询） */
  watchlist: Set<string>;
  /** 切换某只股票的收藏状态 */
  onToggleWatchlist: (code: string) => void;
  /** 档位状态 Map（code → AlertStatusItem），未传则不展示档位按钮 */
  alertStatusItems?: Map<string, AlertStatusItem>;
  /** 打开档位设置弹框（仅已收藏的股票会触发） */
  onOpenAlertSettings?: (code: string) => void;
  defaultSortField?: SortField;
  defaultSortOrder?: SortOrder;
}

export function DividendTable({
  data,
  technicalData,
  onOpenModal,
  selectedStockCodes,
  maxSelect,
  onToggleCompare,
  watchlist,
  onToggleWatchlist,
  alertStatusItems,
  onOpenAlertSettings,
  defaultSortField = 'avg_yield_3y',
  defaultSortOrder = 'desc',
}: DividendTableProps) {
  const [sortField, setSortField] = useState<SortField>(defaultSortField);
  const [sortOrder, setSortOrder] = useState<SortOrder>(defaultSortOrder);
  // popover：扣非同比 / TTM 共用同一状态，kind 区分内容
  const [popover, setPopover] = useState<{
    code: string;
    rect: DOMRect;
    stock: DividendStock;
    kind: 'koufei' | 'ttm';
  } | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);

  // 横滑边缘渐隐：左右遮罩只在「该方向还有未显示的内容」时出现（滚动/视口/数据量变化时重算）
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [edgeFade, setEdgeFade] = useState({ left: false, right: false });
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const update = () => {
      setEdgeFade({
        left: el.scrollLeft > 2,
        right: el.scrollLeft < el.scrollWidth - el.clientWidth - 2,
      });
    };
    update();
    el.addEventListener('scroll', update, { passive: true });
    window.addEventListener('resize', update);
    return () => {
      el.removeEventListener('scroll', update);
      window.removeEventListener('resize', update);
    };
  }, [data.length]);

  const closePopover = useCallback(() => setPopover(null), []);

  // ESC 关闭 + 点击外部关闭
  useEffect(() => {
    if (!popover) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') closePopover();
    };
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node | null;
      if (!t) return;
      if (popoverRef.current && popoverRef.current.contains(t)) return;
      // 触发 cell 用 data-attr 标记，含 kind 前缀避免重码
      const trigger = document.querySelector(`[data-popover-trigger="${popover.kind}:${popover.code}"]`);
      if (trigger && trigger.contains(t)) return;
      closePopover();
    };
    document.addEventListener('keydown', onKey);
    document.addEventListener('mousedown', onDown);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('mousedown', onDown);
    };
  }, [popover, closePopover]);

  // 排序后的数据
  const sortedData = useMemo(() => {
    return [...data].sort((a, b) => {
      let aVal: number, bVal: number;

      // 无数据统一 -Infinity：默认排序（降序）下沉底
      if (sortField === 'avg_yield_3y') {
        aVal = a.avg_yield_3y ?? 0;
        bVal = b.avg_yield_3y ?? 0;
      } else if (sortField === 'realtime_yield') {
        const techA = technicalData.get(a.code);
        const techB = technicalData.get(b.code);
        aVal = calcRealtimeYieldValue(a.dividend_2025, techA?.realtime ?? null);
        bVal = calcRealtimeYieldValue(b.dividend_2025, techB?.realtime ?? null);
      } else if (sortField === 'm120') {
        aVal = technicalData.get(a.code)?.m120 ?? -Infinity;
        bVal = technicalData.get(b.code)?.m120 ?? -Infinity;
      } else if (sortField === 'shareholder_count') {
        aVal = a.shareholder_count ?? -Infinity;
        bVal = b.shareholder_count ?? -Infinity;
      } else if (sortField === 'roe') {
        aVal = a.roe ?? -Infinity;
        bVal = b.roe ?? -Infinity;
      } else {
        aVal = a.net_profit_cagr_3y ?? -Infinity;
        bVal = b.net_profit_cagr_3y ?? -Infinity;
      }

      if (aVal === bVal) return 0;
      const cmp = aVal > bVal ? 1 : -1;
      return sortOrder === 'desc' ? -cmp : cmp;
    });
  }, [data, technicalData, sortField, sortOrder]);

  // 切换排序
  const handleSort = (field: SortField) => {
    if (field === sortField) {
      setSortOrder(prev => prev === 'desc' ? 'asc' : 'desc');
    } else {
      setSortField(field);
      setSortOrder('desc');
    }
  };

  // 渲染排序图标（未激活列用上下箭头，替代 Unicode ↕）
  const SortIcon = ({ field }: { field: SortField }) => {
    if (field !== sortField) {
      return <ChevronUpDownIcon className="w-3 h-3 inline opacity-30" />;
    }
    return sortOrder === 'desc'
      ? <ChevronDownIcon className="w-3 h-3 inline" />
      : <ChevronUpIcon className="w-3 h-3 inline" />;
  };

  // 激活列的 aria-sort（读屏器播报排序方向）
  const ariaSortFor = (field: SortField) =>
    sortField === field ? (sortOrder === 'asc' ? ('ascending' as const) : ('descending' as const)) : undefined;
  if (data.length === 0) {
    return (
      <div className="border border-rule rounded-lg bg-paper-card">
        <div className="py-8 flex items-center justify-center text-ink-muted">
          暂无符合条件的股票，试试调整筛选或搜索词；若基础数据较旧，可打开右上角「数据更新」刷新后再查
        </div>
      </div>
    );
  }

  return (
    <>
      <div className="relative">
      <div ref={scrollRef} className="border border-rule rounded-lg overflow-x-auto bg-paper-card">
      {/* min-w 下限=各列内容最小宽之和：1440px 视口（容器 ~1150px）不横滑，
          sticky 操作列自然失效、不盖住「昨日/M120」；更窄视口才横滑并启用 sticky+左缘阴影 */}
      <table className="w-full min-w-[1120px]">
        <thead className="bg-paper-deep border-b-2 border-ink-strong">
          <tr>
            <th className="w-16 px-2 py-3 text-center text-[11px] font-semibold text-ink-strong uppercase tracking-wider" title="收藏 / 档位监控：为股票设置重仓、加仓、减仓、全卖四个价格，现价触及时提示">
              <StarIconOutline className="w-4 h-4 inline-block text-ink-muted" />
              <span className="ml-1">收藏</span>
            </th>
            <th className="w-16 px-2 py-3 text-left text-[11px] font-semibold text-ink-strong uppercase tracking-wider">
              代码
            </th>
            <th className="w-24 px-2 py-3 text-left text-[11px] font-semibold text-ink-strong uppercase tracking-wider">
              名称
            </th>
            <th className="w-24 px-2 py-3 text-left text-[11px] font-semibold text-ink-strong uppercase tracking-wider">
              行业
            </th>
            {/* 可排序列：th 内放真 button——键盘 Tab/Enter 可达（裸 th+onClick 对键盘用户是死列） */}
            <th className="w-20 px-2 py-3 text-right text-[11px] font-semibold text-ink-strong whitespace-nowrap" title="近三个完整年度分红 ÷ 同期均价" aria-sort={ariaSortFor('avg_yield_3y')}>
              <button type="button" onClick={() => handleSort('avg_yield_3y')} className="w-full inline-flex items-center justify-end gap-1 cursor-pointer hover:text-accent select-none focus:outline-none focus-visible:ring-1 focus-visible:ring-accent/60 rounded" aria-label={`按3年股息率${sortField === 'avg_yield_3y' ? (sortOrder === 'desc' ? '升序' : '降序') : '排序'}`}>
                3年股息率 <SortIcon field="avg_yield_3y" />
              </button>
            </th>
            <th className="w-20 px-2 py-3 text-right text-[11px] font-semibold text-ink-strong whitespace-nowrap" aria-sort={ariaSortFor('realtime_yield')}>
              <button type="button" onClick={() => handleSort('realtime_yield')} title="近 12 个月分红 ÷ 现价" className="w-full inline-flex items-center justify-end gap-1 cursor-pointer hover:text-accent select-none focus:outline-none focus-visible:ring-1 focus-visible:ring-accent/60 rounded" aria-label={`按实时股息率${sortField === 'realtime_yield' ? (sortOrder === 'desc' ? '升序' : '降序') : '排序'}`}>
                实时股息率 <SortIcon field="realtime_yield" />
              </button>
            </th>
            <th className="w-14 px-2 py-3 text-left text-[11px] font-semibold text-ink-strong uppercase tracking-wider" aria-sort={ariaSortFor('m120')} title="M120：120 日均线（价格相对它的高低见「偏离M120」列）">
              <button type="button" onClick={() => handleSort('m120')} className="w-full inline-flex items-center gap-1 cursor-pointer hover:text-accent select-none focus:outline-none focus-visible:ring-1 focus-visible:ring-accent/60 rounded" aria-label={`按M120（120日均线）${sortField === 'm120' ? (sortOrder === 'desc' ? '升序' : '降序') : '排序'}`}>
                M120 <SortIcon field="m120" />
              </button>
            </th>
            <th className="w-16 px-2 py-3 text-left text-[11px] font-semibold text-ink-strong whitespace-nowrap" aria-sort={ariaSortFor('shareholder_count')}>
              <button type="button" onClick={() => handleSort('shareholder_count')} className="w-full inline-flex items-center gap-1 cursor-pointer hover:text-accent select-none focus:outline-none focus-visible:ring-1 focus-visible:ring-accent/60 rounded" aria-label={`按户数${sortField === 'shareholder_count' ? (sortOrder === 'desc' ? '升序' : '降序') : '排序'}`}>
                户数 <SortIcon field="shareholder_count" />
              </button>
            </th>
            <th className="w-16 px-2 py-3 text-right text-[11px] font-semibold text-ink-strong uppercase tracking-wider" aria-sort={ariaSortFor('roe')}>
              <button type="button" onClick={() => handleSort('roe')} className="w-full inline-flex items-center justify-end gap-1 cursor-pointer hover:text-accent select-none focus:outline-none focus-visible:ring-1 focus-visible:ring-accent/60 rounded" aria-label={`按ROE${sortField === 'roe' ? (sortOrder === 'desc' ? '升序' : '降序') : '排序'}`}>
                ROE <SortIcon field="roe" />
              </button>
            </th>
            <th className="w-20 px-2 py-3 text-right text-[11px] font-semibold text-ink-strong uppercase tracking-wider" title="最新季度扣非净利润同比增速；点单元格看明细">
              扣非同比
            </th>
            <th className="w-20 px-2 py-3 text-right text-[11px] font-semibold text-ink-strong uppercase tracking-wider" aria-sort={ariaSortFor('cagr_3y')}>
              <button type="button" onClick={() => handleSort('cagr_3y')} title="扣非净利润 3 年复合年均增长率" className="w-full inline-flex items-center justify-end gap-1 cursor-pointer hover:text-accent select-none focus:outline-none focus-visible:ring-1 focus-visible:ring-accent/60 rounded" aria-label={`按3年CAGR${sortField === 'cagr_3y' ? (sortOrder === 'desc' ? '升序' : '降序') : '排序'}`}>
                3年CAGR <SortIcon field="cagr_3y" />
              </button>
            </th>
            <th className="w-16 px-2 py-3 text-right text-[11px] font-semibold text-ink-strong uppercase tracking-wider" title="近一年分红 ÷ 净利润：60%–80% 标绿，>80% 偏红">
              分红比例
            </th>
            <th className="w-40 px-2 py-3 text-left text-[11px] font-semibold text-ink-strong whitespace-nowrap" title="现价相对 120 日均线的高低：正数在均线上方，负数在下方">
              偏离M120
            </th>
            {/* 全断点 sticky：移动端主操作（对比/年度/分红/板块/波动）此前要横滑 ~800px 才够得着；
                钉在右缘 + 左缘软阴影（冻结列标准暗示：左侧还有被盖住的内容） */}
            <th className="w-64 max-md:w-[150px] px-2 py-3 text-center text-[11px] font-semibold text-ink-strong uppercase tracking-wider border-l border-rule sticky right-0 z-20 bg-paper-deep shadow-[-8px_0_8px_-8px_rgba(0,0,0,0.28)]">
              操作
            </th>
          </tr>
        </thead>
        <tbody>
          {sortedData.map((stock) => {
            const technical = technicalData.get(stock.code) || null;
            const m120Value = formatM120(technical);
            const priceInfo = formatPriceDeviation(technical);
            const isSelected = selectedStockCodes.includes(stock.code);
            const isMaxReached = selectedStockCodes.length >= maxSelect && !isSelected;

            return (
              <tr
                key={stock.code}
                className={`
                  border-b border-rule transition-all duration-200 ease-out cursor-pointer group
                  ${isSelected
                    ? '!bg-info-tint'
                    : 'even:bg-paper-tint hover:bg-paper-deep hover:shadow-sm hover:shadow-info/10'
                  }
                `}
                tabIndex={0}
                onClick={() => onOpenModal('quarterly', stock)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    onOpenModal('quarterly', stock);
                  }
                }}
              >
                <td className="w-16 px-2 py-3 text-center">
                  <div className="flex items-center justify-center gap-0.5">
                    <button
                      onClick={(e) => {
                        e.stopPropagation();
                        onToggleWatchlist(stock.code);
                      }}
                      title={watchlist.has(stock.code) ? '取消收藏' : '加入收藏'}
                      aria-label={watchlist.has(stock.code) ? `取消收藏 ${stock.name}` : `收藏 ${stock.name}`}
                      className="inline-flex items-center justify-center w-7 h-7 max-md:min-w-11 max-md:min-h-11 rounded transition-colors hover:bg-paper-deep"
                    >
                      {watchlist.has(stock.code) ? (
                        <StarIconSolid className="w-5 h-5 text-yellow-400" />
                      ) : (
                        <StarIconOutline className="w-5 h-5 text-gray-500 hover:text-yellow-400" />
                      )}
                    </button>
                    {watchlist.has(stock.code) && onOpenAlertSettings && (
                      <AlertBellButton
                        code={stock.code}
                        item={alertStatusItems?.get(stock.code)}
                        technical={technical}
                        onClick={() => onOpenAlertSettings(stock.code)}
                      />
                    )}
                  </div>
                </td>
                <td className="w-16 px-2 py-3 font-mono text-sm text-gray-300">
                  {stock.code}
                </td>
                <td className="w-24 px-2 py-3 text-sm font-semibold text-ink-strong whitespace-nowrap">
                  {stock.name}
                  {stock.is_custom && (
                    <span
                      className="ml-1 align-middle text-[10px] font-normal text-ink-soft border border-rule rounded px-1 py-px"
                      title="池外自选股：手动添加的主板个股，不受红利池筛选约束"
                    >
                      自选
                    </span>
                  )}
                </td>
                <td className="w-24 px-2 py-3 text-xs text-gray-300 leading-tight">
                  {(() => {
                    // 取最细一级有值的行业（此前固定三行，缺级时满屏「-」）
                    const levels = [stock.sw_level3, stock.sw_level2, stock.sw_level1]
                      .map((v) => v?.trim())
                      .filter((v): v is string => !!v);
                    const industry = levels[0];
                    if (!industry) return <span className="text-gray-400" title="行业数据未采集">未采集</span>;
                    const display = truncateIndustry(industry);
                    return (
                      <span className="truncate block" title={display !== industry ? industry : undefined}>
                        {display}
                      </span>
                    );
                  })()}
                </td>
                <td className="w-20 px-2 py-3 text-sm text-right">
                  <span className={`font-mono ${
                    stock.avg_yield_3y && stock.avg_yield_3y >= 5
                      ? 'text-good-deep font-semibold'
                      : stock.avg_yield_3y && stock.avg_yield_3y >= 3
                      ? 'text-good font-medium'
                      : 'text-ink-soft font-medium'
                  }`}>
                    {stock.avg_yield_3y ? `${formatValue(stock.avg_yield_3y)}%` : <span title="近 3 年分红数据未采集">未采集</span>}
                  </span>
                </td>
                <td
                  data-popover-trigger={`ttm:${stock.code}`}
                  className={`w-20 px-2 py-3 text-sm text-right select-none ${
                    technical && technical.yield_ttm !== null && technical.yield_ttm !== undefined
                      ? `cursor-pointer hover:bg-paper-tint focus:outline-none focus-visible:ring-1 focus-visible:ring-accent/60 rounded-sm ${popover?.code === stock.code && popover.kind === 'ttm' ? 'bg-paper-tint' : ''}`
                      : ''
                  }`}
                  role="button"
                  tabIndex={
                    technical && technical.yield_ttm !== null && technical.yield_ttm !== undefined ? 0 : -1
                  }
                  aria-expanded={popover?.code === stock.code && popover.kind === 'ttm'}
                  aria-label={
                    technical && technical.yield_ttm !== null && technical.yield_ttm !== undefined
                      ? `${stock.name} 实时股息率 ${formatRealtimeYield(stock.dividend_2025, technical?.realtime ?? null)}，按 Enter 查看 TTM 详情`
                      : `${stock.name} 无 TTM 数据`
                  }
                  onClick={(e) => {
                    e.stopPropagation();
                    if (!technical || technical.yield_ttm === null || technical.yield_ttm === undefined) return;
                    const rect = e.currentTarget.getBoundingClientRect();
                    if (popover?.code === stock.code && popover.kind === 'ttm') {
                      closePopover();
                    } else {
                      setPopover({ code: stock.code, rect, stock, kind: 'ttm' });
                    }
                  }}
                  onKeyDown={(e) => {
                    if (e.key !== 'Enter' && e.key !== ' ') return;
                    e.preventDefault();
                    e.stopPropagation();
                    if (!technical || technical.yield_ttm === null || technical.yield_ttm === undefined) return;
                    const rect = e.currentTarget.getBoundingClientRect();
                    if (popover?.code === stock.code && popover.kind === 'ttm') {
                      closePopover();
                    } else {
                      setPopover({ code: stock.code, rect, stock, kind: 'ttm' });
                    }
                  }}
                  title={
                    technical && technical.yield_ttm !== null && technical.yield_ttm !== undefined
                      ? '近 12 个月分红 ÷ 现价；按 Enter 看明细'
                      : '无近 12 个月分红数据'
                  }
                >
                  {(() => {
                    const realtimeYield = formatRealtimeYield(stock.dividend_2025, technical?.realtime ?? null);
                    if (realtimeYield === '-') return <span className="text-ink-soft font-mono">-</span>;
                    const yieldVal = parseFloat(realtimeYield);
                    return (
                      <span className={`font-mono ${
                        yieldVal >= 5
                          ? 'text-good-deep font-semibold'
                          : yieldVal >= 3
                          ? 'text-good font-medium'
                          : 'text-ink-soft font-medium'
                      }`}>
                        {realtimeYield}
                      </span>
                    );
                  })()}
                </td>
                <td className="w-14 px-2 py-3 text-sm text-ink font-mono">
                  {m120Value}
                </td>
                <td className="w-16 px-1.5 py-3 text-sm text-ink font-mono whitespace-nowrap">
                  {formatShareholderCount(stock.shareholder_count)}
                </td>
                <td className="w-16 px-1.5 py-3 text-sm text-right whitespace-nowrap">
                  {stock.roe !== null && stock.roe !== undefined
                    ? (
                      <span
                        className={`font-mono ${
                          stock.roe < 0 ? 'text-bad font-medium' :
                          stock.roe >= 10 ? 'text-good-deep font-semibold' :
                          'text-ink font-medium'
                        }`}
                      >
                        {stock.roe < 0 ? '▼ ' : stock.roe >= 10 ? '▲ ' : ''}{stock.roe.toFixed(2)}%
                      </span>
                    )
                    : <span className="text-gray-400 font-mono" title="财务数据未采集">未采集</span>}
                </td>
                <td
                  data-popover-trigger={`koufei:${stock.code}`}
                  className={`w-20 px-1.5 py-3 text-sm text-right whitespace-nowrap select-none ${
                    stock.latest_quarter_yoy_pct !== null && stock.latest_quarter_yoy_pct !== undefined
                      ? `cursor-pointer hover:bg-paper-tint focus:outline-none focus-visible:ring-1 focus-visible:ring-accent/60 rounded-sm ${popover?.code === stock.code && popover.kind === 'koufei' ? 'bg-paper-tint' : ''}`
                      : ''
                  }`}
                  role="button"
                  tabIndex={
                    stock.latest_quarter_yoy_pct !== null && stock.latest_quarter_yoy_pct !== undefined ? 0 : -1
                  }
                  aria-expanded={popover?.code === stock.code && popover.kind === 'koufei'}
                  aria-label={
                    stock.latest_quarter_yoy_pct !== null && stock.latest_quarter_yoy_pct !== undefined
                      ? `${stock.name} ${latestQuarterLabel(stock)} 扣非同比，按 Enter 查看详情`
                      : `${stock.name} 无最新季度数据`
                  }
                  onClick={(e) => {
                    e.stopPropagation();
                    if (stock.latest_quarter_yoy_pct === null || stock.latest_quarter_yoy_pct === undefined) return;
                    const rect = e.currentTarget.getBoundingClientRect();
                    if (popover?.code === stock.code && popover.kind === 'koufei') {
                      closePopover();
                    } else {
                      setPopover({ code: stock.code, rect, stock, kind: 'koufei' });
                    }
                  }}
                  onKeyDown={(e) => {
                    if (e.key !== 'Enter' && e.key !== ' ') return;
                    e.preventDefault();
                    e.stopPropagation();
                    if (stock.latest_quarter_yoy_pct === null || stock.latest_quarter_yoy_pct === undefined) return;
                    const rect = e.currentTarget.getBoundingClientRect();
                    if (popover?.code === stock.code && popover.kind === 'koufei') {
                      closePopover();
                    } else {
                      setPopover({ code: stock.code, rect, stock, kind: 'koufei' });
                    }
                  }}
                  title={
                    stock.latest_quarter_yoy_pct !== null && stock.latest_quarter_yoy_pct !== undefined
                      ? `查看 ${latestQuarterLabel(stock)} 扣非同比`
                      : '无最新季度数据'
                  }
                >
                  {(() => {
                    const v = stock.net_profit_ex_non_recurring_yoy;
                    if (v !== null && v !== undefined) {
                      return (
                        <span className={`font-mono font-medium ${v > 0 ? 'text-up' : v < 0 ? 'text-down' : 'text-ink'}`}>
                          {v > 0 ? '▲ ' : v < 0 ? '▼ ' : ''}{v.toFixed(2)}%
                        </span>
                      );
                    }
                    return <span className="text-ink-soft font-mono">无法计算</span>;
                  })()}
                </td>
                <td className="w-20 px-1.5 py-3 text-sm text-right whitespace-nowrap">
                  {stock.net_profit_cagr_3y !== null && stock.net_profit_cagr_3y !== undefined
                    ? (
                      <span className={`font-mono font-medium ${stock.net_profit_cagr_3y > 0 ? 'text-up' : stock.net_profit_cagr_3y < 0 ? 'text-down' : 'text-ink'}`}>
                        {stock.net_profit_cagr_3y > 0 ? '▲ ' : stock.net_profit_cagr_3y < 0 ? '▼ ' : ''}{stock.net_profit_cagr_3y.toFixed(2)}%
                      </span>
                    )
                    : <span className="text-ink-soft font-mono">无法计算</span>}
                </td>
                <td className="w-16 px-2 py-3 text-sm text-right">
                  {stock.payout_ratio !== null && stock.payout_ratio !== undefined
                    ? (
                      <span
                        className={`font-mono ${
                          stock.payout_ratio < 30 ? 'text-ink-soft font-medium' :
                          stock.payout_ratio < 60 ? 'text-ink font-medium' :
                          stock.payout_ratio <= 80 ? 'text-good font-semibold' :
                          'text-accent font-bold'
                        }`}
                      >
                        {stock.payout_ratio.toFixed(2)}%
                      </span>
                    )
                    : <span className="text-ink-soft font-mono">亏损/-</span>}
                </td>
                <td className="w-40 px-2 py-3 text-xs text-gray-300 leading-tight">
                  <div className="text-xs leading-tight">
                    <div>{priceInfo.closeText}（<span className={priceInfo.closeDev.cls}>{priceInfo.closeDev.str}</span>）</div>
                    <div className="flex items-center gap-1 mt-1">
                      <span>{priceInfo.realtimeText}（<span className={priceInfo.realtimeDev.cls}>{priceInfo.realtimeDev.str}</span>）</span>
                    </div>
                  </div>
                </td>
                <td className={`w-64 max-md:w-[164px] px-2 py-3 text-center border-l border-rule sticky right-0 z-10 shadow-[-8px_0_8px_-8px_rgba(0,0,0,0.28)] ${isSelected ? 'bg-info-tint' : 'bg-paper-card group-even:bg-paper-tint group-hover:bg-paper-deep'}`}>
                  <div className="flex flex-wrap items-center justify-center gap-1">
                    <Button
                      variant={isSelected ? 'primary' : 'ghost'}
                      size="sm"
                      onClick={(e) => {
                        e.stopPropagation();
                        onToggleCompare(stock);
                      }}
                      disabled={isMaxReached}
                      className={`
                        h-7 max-md:h-11 px-1.5 flex items-center gap-0 whitespace-nowrap border transition-all duration-200
                        ${isSelected
                          ? 'border-accent bg-accent text-white'
                          : 'border-rule bg-paper-card text-ink hover:bg-paper-tint hover:border-info hover:text-info'
                        }
                        ${isMaxReached
                          ? 'opacity-50 cursor-not-allowed'
                          : ''
                        }
                      `}
                      aria-label={isSelected
                        ? `取消选中 ${stock.name} 进行对比`
                        : `选中 ${stock.name} 进行对比`
                      }
                    >
                      <ScaleIcon className="w-3.5 h-3.5" aria-hidden="true" />
                      对比
                    </Button>
                    {/* 分隔线：对比 vs 时间维度 */}
                    <div className="w-px h-5 bg-rule mx-1 flex-shrink-0" aria-hidden="true" />
                    {/* 时间维度组：年度 + 记录 */}
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={(e) => {
                        e.stopPropagation();
                        onOpenModal('yearly', stock);
                      }}
                      className="h-7 max-md:h-11 px-2 text-xs text-ink font-medium whitespace-nowrap border border-rule bg-paper-card hover:bg-paper-tint hover:border-info hover:text-info shadow-sm shadow-ink/10 transition-all duration-200"
                      title="年度详情"
                    >
                      <CalendarDaysIcon className="w-3.5 h-3.5" aria-hidden="true" />
                      年度
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={(e) => {
                        e.stopPropagation();
                        onOpenModal('quarterly', stock);
                      }}
                      className="h-7 max-md:h-11 px-2 text-xs text-ink font-medium whitespace-nowrap border border-rule bg-paper-card hover:bg-paper-tint hover:border-info hover:text-info shadow-sm shadow-ink/10 transition-all duration-200"
                      title="季度分红记录"
                    >
                      <BanknotesIcon className="w-3.5 h-3.5" aria-hidden="true" />
                      分红
                    </Button>
                    {/* 分隔线：时间维度 vs 横向维度 */}
                    <div className="w-px h-5 bg-rule mx-1 flex-shrink-0" aria-hidden="true" />
                    {/* 横向维度组：板块 + 波动 */}
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={(e) => {
                        e.stopPropagation();
                        onOpenModal('sector', stock);
                      }}
                      className="h-7 max-md:h-11 px-2 text-xs text-ink font-medium whitespace-nowrap border border-rule bg-paper-card hover:bg-paper-tint hover:border-info hover:text-info shadow-sm shadow-ink/10 transition-all duration-200"
                      title="板块归属"
                    >
                      <Square3Stack3DIcon className="w-3.5 h-3.5" aria-hidden="true" />
                      板块
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={(e) => {
                        e.stopPropagation();
                        onOpenModal('volatility', stock);
                      }}
                      className="h-7 max-md:h-11 px-2 text-xs text-ink font-medium whitespace-nowrap border border-rule bg-paper-card hover:bg-paper-tint hover:border-info hover:text-info shadow-sm shadow-ink/10 transition-all duration-200"
                      title="价格波动"
                    >
                      <ArrowTrendingUpIcon className="w-3.5 h-3.5" aria-hidden="true" />
                      波动
                    </Button>
                  </div>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      </div>
      {edgeFade.left && (
        <div aria-hidden="true" className="pointer-events-none absolute inset-y-0 left-0 w-8 rounded-l-lg bg-gradient-to-r from-paper-card to-transparent" />
      )}
      {edgeFade.right && (
        <div aria-hidden="true" className="pointer-events-none absolute inset-y-0 right-0 w-8 rounded-r-lg bg-gradient-to-l from-paper-card to-transparent" />
      )}
      </div>
    {/* 移动端横滚提示：放在滚动容器外、卡片内，桌面不占空间 */}
    <p className="hidden max-md:block border-x border-b border-rule rounded-b-lg bg-paper-card px-3 py-2 text-[11px] text-ink-soft select-none" aria-hidden="true">
      ← 左右滑动查看更多列，操作按钮钉在右缘 →
    </p>
    {mounted && popover && createPortal(
      <FinancialPopover
        ref={popoverRef}
        stock={popover.stock}
        anchorRect={popover.rect}
        kind={popover.kind}
        technical={technicalData.get(popover.code) ?? null}
      />,
      document.body,
    )}
    </>
  );
}

/**
 * 财务 popover：扣非同比 / TTM 股息率 共用组件，按 kind 渲染不同内容。
 */
type FinancialPopoverProps = {
  stock: DividendStock;
  anchorRect: DOMRect;
  kind: 'koufei' | 'ttm';
  technical: TechnicalIndicators | null;
};

const FinancialPopover = forwardRef<HTMLDivElement, FinancialPopoverProps>(function FinancialPopover(
  { stock, anchorRect, kind, technical },
  ref,
) {
  // 位置：默认 cell 上方；上方空间不够则下方
  const popHeight = 130;
  const placeAbove = anchorRect.top > popHeight + 16;
  const top = placeAbove ? anchorRect.top - 12 : anchorRect.bottom + 12;
  const transformY = placeAbove ? '-100%' : '0%';
  const arrowPos = placeAbove ? '-bottom-2' : '-top-2';
  const arrowRotate = placeAbove ? 'rotate-180' : '';

  // ----- koufei: 最新季度扣非同比（报告期取后端 latest_quarter_label） -----
  if (kind === 'koufei') {
    const yoy = stock.latest_quarter_yoy_pct;
    const amount = stock.latest_quarter_net_profit_ex_non_recurring;
    if (yoy === null || yoy === undefined) return null;
    const positive = yoy >= 0;
    // 扣非同比是「有向变化」：红涨绿跌（up=红涨/down=绿跌），与主表 :560 单元格同色
    const accent = positive ? 'bg-up' : 'bg-down';
    const accentText = positive ? 'text-up-deep' : 'text-down-deep';
    const label = latestQuarterLabel(stock);
    const hasLabel = Boolean(stock.latest_quarter_label);

    return (
      <PopoverShell
        ref={ref}
        anchorRect={anchorRect}
        top={top}
        transformY={transformY}
        arrowPos={arrowPos}
        arrowRotate={arrowRotate}
        accent={accent}
        ariaLabel="最新季度扣非同比详情"
      >
        <div className="px-4 pt-3 pb-1.5">
          <div className="flex items-center gap-2">
            <span className={`inline-block w-1.5 h-1.5 rounded-full ${accent}`} aria-hidden />
            <span className="text-[11px] font-semibold tracking-wider text-gray-200">
              {label} 扣非同比
            </span>
          </div>
          {hasLabel && (
            <div className="text-xs text-gray-400 mt-0.5 pl-3.5 font-mono">
              vs {prevYearQuarterLabel(label)}
            </div>
          )}
        </div>

        <div className="px-4 pb-3">
          <div className={`flex items-baseline gap-1.5 font-mono ${accentText}`}>
            <span className="text-xs opacity-70 leading-none">{positive ? '↑' : '↓'}</span>
            <span className="text-[26px] font-bold tabular-nums leading-none">
              {positive ? '+' : ''}{yoy.toFixed(2)}<span className="text-base ml-0.5">%</span>
            </span>
          </div>
          {amount !== null && amount !== undefined && (
            <div className="text-xs text-gray-400 mt-2">
              扣非净利润{' '}
              <span className="font-mono text-gray-200 tabular-nums">
                {formatYi(amount)}
              </span>
            </div>
          )}
        </div>
      </PopoverShell>
    );
  }

  // ----- ttm: TTM 股息率 -----
  const ttm = technical?.yield_ttm ?? null;
  if (ttm === null || ttm === undefined) return null;

  const realtime = technical?.realtime ?? null;
  const realtimeYieldStr = realtime !== null && stock.dividend_2025
    ? `${(stock.dividend_2025 / realtime * 100).toFixed(2)}%`
    : null;

  // TTM 颜色：>=5 绿加粗，>=3 绿，否则灰（质量档：绿好，与涨跌方向解耦）
  const ttmClass = ttm >= 5
    ? 'text-good-deep'
    : ttm >= 3
    ? 'text-good'
    : 'text-gray-300';
  const accent = 'bg-sky-500';

  return (
    <PopoverShell
      ref={ref}
      anchorRect={anchorRect}
      top={top}
      transformY={transformY}
      arrowPos={arrowPos}
      arrowRotate={arrowRotate}
      accent={accent}
      ariaLabel="TTM 股息率详情"
    >
      <div className="px-4 pt-3 pb-1.5">
        <div className="flex items-center gap-2">
          <span className={`inline-block w-1.5 h-1.5 rounded-full ${accent}`} aria-hidden />
          <span className="text-[11px] font-semibold tracking-wider text-gray-200">
            TTM 股息率
          </span>
        </div>
        <div className="text-xs text-gray-400 mt-0.5 pl-3.5 font-mono">
          滚动 12 月 / 实时价
        </div>
      </div>

      <div className="px-4 pb-3">
        <div className={`flex items-baseline gap-1.5 font-mono ${ttmClass}`}>
          <span className="text-[26px] font-bold tabular-nums leading-none">
            {ttm.toFixed(2)}<span className="text-base ml-0.5">%</span>
          </span>
        </div>
        {realtimeYieldStr !== null && (
          <div className="text-xs text-gray-400 mt-2">
            实时股息率{' '}
            <span className="font-mono text-gray-200 tabular-nums">{realtimeYieldStr}</span>
          </div>
        )}
      </div>
    </PopoverShell>
  );
});

/**
 * Popover 外壳：定位 + 边框 + 箭头。两个 kind 共用。
 */
type PopoverShellProps = {
  anchorRect: DOMRect;
  top: number;
  transformY: string;
  arrowPos: string;
  arrowRotate: string;
  accent: string;
  ariaLabel: string;
  children: React.ReactNode;
};

const PopoverShell = forwardRef<HTMLDivElement, PopoverShellProps>(function PopoverShell(
  { anchorRect, top, transformY, arrowPos, arrowRotate, accent, ariaLabel, children },
  ref,
) {
  return (
    <div
      ref={ref}
      role="dialog"
      aria-label={ariaLabel}
      className="fixed z-50 w-60 rounded-md bg-gray-900 border border-blue-500/30 shadow-2xl shadow-black/70"
      style={{
        left: anchorRect.left + anchorRect.width / 2,
        top,
        transform: `translateX(-50%) translateY(${transformY})`,
      }}
      onClick={(e) => e.stopPropagation()}
    >
      {/* 左 border accent */}
      <div className={`absolute left-0 top-0 bottom-0 w-0.5 rounded-l-md ${accent}`} aria-hidden />

      {children}

      {/* 底部/顶部箭头 */}
      <div
        className={`absolute left-1/2 -translate-x-1/2 ${arrowPos} ${arrowRotate}`}
        aria-hidden
      >
        <div
          className="w-0 h-0"
          style={{
            borderLeft: '7px solid transparent',
            borderRight: '7px solid transparent',
            borderTop: '7px solid var(--color-paper)',
            filter: 'drop-shadow(0 1px 0 rgba(184, 92, 56, 0.3))',
          }}
        />
      </div>
    </div>
  );
});


/**
 * AlertBellButton — 档位监控铃铛按钮（嵌在收藏列）
 *
 * 状态：
 *   未配置  → 灰色铃铛
 *   已配置未启用 → 浅色铃铛
 *   已启用未触发 → 蓝色铃铛
 *   今日触发 → 红/绿铃铛 + emoji badge（绿=买入，红=卖出）
 */
function AlertBellButton({
  code,
  item,
  technical,
  onClick,
}: {
  code: string;
  item?: AlertStatusItem;
  technical: TechnicalIndicators | null;
  onClick: () => void;
}) {
  if (!item) {
    // 已收藏但还未拉到 status（loading），不显示，避免闪动
    return null;
  }

  const currentPrice = technical?.realtime ?? technical?.close ?? null;
  const hasLevels = item.has_levels;

  // 找到"距离当前价最近的档位"用于 tooltip
  let nearestHint = '';
  if (currentPrice !== null && item.levels) {
    const candidates: Array<{ key: LevelKey; price: number; distance: number }> = [];
    (Object.keys(item.levels) as LevelKey[]).forEach(k => {
      const lv = item.levels?.[k];
      if (lv && lv.price > 0) {
        candidates.push({ key: k, price: lv.price, distance: Math.abs(currentPrice - lv.price) / lv.price });
      }
    });
    if (candidates.length > 0) {
      candidates.sort((a, b) => a.distance - b.distance);
      const nearest = candidates[0];
      const pct = ((currentPrice - nearest.price) / nearest.price) * 100;
      nearestHint = `最近：${LEVEL_META[nearest.key].emoji}${LEVEL_META[nearest.key].label} ¥${nearest.price.toFixed(2)}（${pct >= 0 ? '+' : ''}${pct.toFixed(2)}%）`;
    }
  }

  // 状态映射到颜色 + title（推送与监控已移除：只剩「配没配档位」两种）
  // 默认色用 text-ink-soft（暖白主题下 gray-600 / ink-muted 都偏暗，铃铛隐形）
  const bellClass = hasLevels ? 'text-blue-400 hover:text-blue-300' : 'text-ink-soft hover:text-ink-strong';
  const title = hasLevels
    ? `已配置 ${item.level_count} 档（重仓/加仓/减仓/全卖价格）· ${nearestHint}`
    : '点击设置档位：重仓/加仓/减仓/全卖四个价格，现价触及时提示';

  return (
    <button
      onClick={(e) => {
        e.stopPropagation();
        onClick();
      }}
      title={title}
      aria-label={`设置 ${code} 档位监控（现价触及重仓/加仓/减仓/全卖价格时提示）`}
      className="relative inline-flex items-center justify-center w-7 h-7 max-md:min-w-11 max-md:min-h-11 rounded transition-colors hover:bg-paper-deep"
    >
      <BellIcon className={`w-4 h-4 ${bellClass}`} />
    </button>
  );
}
