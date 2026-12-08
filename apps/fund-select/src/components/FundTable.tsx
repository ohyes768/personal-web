/**
 * 基金主表格：PRD 主表列 + 回撤进度条 + 行末对比按钮 + 排序
 */
'use client';

import Link from 'next/link';

import type { SortOrder } from './SortableHeader';
import { SortableHeader } from './SortableHeader';
import type { FundListItem } from '@/lib/types';
import { resolveCoarseLabel } from '@/lib/types';
import { sharpeTrendHref } from '@/lib/sharpe-trend';
import { RankInline } from '@/lib/rankColor';

interface FundTableProps {
  items: FundListItem[];
  loading: boolean;
  error: string | null;
  sort: string;
  order: SortOrder;
  onSort: (field: string) => void;
  isSelected: (code: string) => boolean;
  isCompareFull: boolean;
  onToggleCompare: (fund: FundListItem) => void;
  /** 隐藏「利率债」列（股票 tab 用；债基 tab 默认 true 兼容） */
  showBondColumns?: boolean;
  /** 显示夏普列（股票 tab 用；债基 tab 默认 false） */
  showRiskColumns?: boolean;
  /** 行点击回调（股票 tab 用来打开详情弹框；债基 tab 不传） */
  onRowClick?: (fund: FundListItem) => void;
  /** 回撤进度条封顶值（百分比）。债基默认 20，股票默认 60 */
  ddBarCapPct?: number;
  /** 市场 tab 类型列上下文：影响 chip 文案（债基侧 value/label 不同）；老 tab 不传 */
  marketKind?: 'stock' | 'bond';
  /** 「市场」态标出雪球三分法成员（行内徽章）；三分法态整表都是名单成员，不用标 */
  showCuratedBadge?: boolean;
  /** 代码列可点跳「夏普走势」独立页（仅股基 tab 传 true；债基第一版不支持）。
   *  点击需 stopPropagation，避免同时触发 onRowClick 打开详情抽屉。 */
  trendEnabled?: boolean;
  /** 点「夏普」列数值就地打开走势弹框的回调（股基 tab 传）。
   *  代码列仍是跳独立页；夏普列数值才是弹框入口。 */
  onTrendOpen?: (code: string) => void;
  /** 代码搜索态（11-16）：命中的那一行高亮（与对比选中的 info-tint 区分开）。 */
  highlightCode?: string | null;
  /** 空列表文案覆盖（代码搜索查不到时说明「该代码不在库中」）。 */
  emptyHint?: string;
  /** 当前生效的数值/类型筛选条件数（空态文案用：点名「有 N 项筛选」而不是笼统说「调整筛选」）。 */
  activeFilterCount?: number;
  /** 空态「清空筛选」按钮回调（默认四维非空导致 0 命中时，用户不必逐个清空）。 */
  onClearFilters?: () => void;
}

const NAME_MAX = 10;

/** 夏普悬停说明（IR / α / γ / α-IR / 超额 3y 等风险拆解指标已下放到详情块） */
const RISK_TIPS: Record<string, string> = {
  sharpe: '夏普比率：每承担 1 份波动，换来的超额收益（相对无风险利率）。>1 优秀；<0 意味着近 3 年还没跑赢无风险收益',
};

const fmt = (v: number | null | undefined, digits = 2, suffix = ''): string => {
  if (v === null || v === undefined) return '-';
  return `${v.toFixed(digits)}${suffix}`;
};

const fmtRet = (v: number | null | undefined): string => {
  if (v === null || v === undefined) return '-';
  return `${v >= 0 ? '+' : ''}${v.toFixed(2)}%`;
};

const retColor = (v: number | null | undefined): string => {
  if (v === null || v === undefined) return 'text-ink-soft';
  return v >= 0 ? 'text-up' : 'text-down';
};

const truncateName = (name: string, max = NAME_MAX): string =>
  name.length > max ? `${name.slice(0, max)}…` : name;

/** 类型列：上行浅灰底 chip 显示 5 粗类别，下行灰字显示精确 market_subtype。
 *  - 已知 subtype → 两行（chip + 小字）
 *  - 未知 subtype（如QDII-商品 / 商品 / 其他） → 单行灰字
 *  - subtype 为空 → 单行 "-"
 *  - showCuratedBadge 且该行 in_curated → 粗类别 chip 旁加「三分法」徽章
 *    （市场态下标出哪些是雪球三分法选中的；三分法态下整表都是名单成员，不重复标） */
function TypeCell({
  subtype, kind, inCurated, showCuratedBadge,
}: {
  subtype: string | null;
  kind?: 'stock' | 'bond';
  inCurated?: boolean;
  showCuratedBadge?: boolean;
}) {
  if (!subtype) return <span className="text-ink-soft">-</span>;
  const coarse = resolveCoarseLabel(subtype, kind);
  const badge = showCuratedBadge && inCurated ? (
    <span
      className="shrink-0 px-1 py-0.5 rounded text-[11px] font-medium bg-accent/15 text-accent"
      title="雪球三分法名单成员"
    >
      三分法
    </span>
  ) : null;
  if (!coarse) {
    return (
      <div className="flex flex-col gap-0.5 leading-tight">
        <span className="text-ink-soft">{subtype}</span>
        {badge}
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-0.5 leading-tight">
      <span className="flex flex-wrap items-center gap-1">
        {/* F23：粗分类（雪球三分法口径）与官方类型是两套体系，会"看起来矛盾"
            （如 纯债型 挂在 债券型-混合一级 下）。给粗分类 chip 加一行说明，
            不删任一套，保留原信息量。 */}
        <span
          className="inline-block px-1.5 py-0.5 rounded text-[11px] font-medium bg-paper-tint text-ink-strong"
          title={`粗分类（三分法口径）：${coarse}。下方为官方登记类型，两套口径并存`}
        >
          {coarse}
        </span>
        {badge}
      </span>
      <span className="text-[11px] text-ink-soft">{subtype}</span>
    </div>
  );
}

/** 近 3 年回撤：数字 + 单元格内细条，避免横向占宽
 *  - dd_3y 在数据层是负百分数（如 -15 表示回撤 15%），显示时取绝对值即可
 *  - 进度条封顶值由调用方传入（债基 20、股票 60），区分不同基金的回撤量级
 */
const DD_BAR_CAP_BOND = 20;
const DD_BAR_CAP_STOCK = 60;
function DrawdownBar({ dd, capPct }: { dd: number | null; capPct: number }) {
  if (dd === null) return <span className="text-ink-soft">-</span>;
  const pctValue = Math.abs(dd);
  const widthPct = Math.min(pctValue / capPct, 1) * 100;
  return (
    <div className="flex flex-col items-end gap-0.5 min-w-0">
      <span className="tnum text-xs text-down">{pctValue.toFixed(2)}%</span>
      <div className="w-full max-w-[3.5rem] h-1 bg-rule rounded-full overflow-hidden" aria-hidden="true">
        <div className="h-full bg-down rounded-full" style={{ width: `${widthPct}%` }} />
      </div>
    </div>
  );
}

function HoverName({ name }: { name: string }) {
  const truncated = name.length > NAME_MAX;
  return (
    <span
      className={truncated ? 'hover-tip' : undefined}
      data-tip={truncated ? name : undefined}
      aria-label={name}
    >
      {truncateName(name)}
    </span>
  );
}

export function FundTable({
  items, loading, error, sort, order, onSort, isSelected, isCompareFull, onToggleCompare,
  showBondColumns = true, showRiskColumns = false, onRowClick,
  ddBarCapPct = DD_BAR_CAP_BOND, marketKind, trendEnabled = false,
  onTrendOpen, highlightCode = null, emptyHint, showCuratedBadge = false,
  activeFilterCount, onClearFilters,
}: FundTableProps) {
  if (loading) {
    return (
      <div className="p-8 space-y-2 animate-pulse" aria-label="加载中">
        {Array.from({ length: 8 }).map((_, i) => (
          <div key={i} className="h-9 bg-paper-tint rounded" />
        ))}
      </div>
    );
  }

  if (error) {
    return (
      <div className="p-8 text-center">
        <p className="text-down mb-1 text-sm">加载失败</p>
        <p className="text-xs text-ink-soft mb-4">{error}</p>
        <p className="text-sm text-ink-muted">请确认后端服务已启动，或稍后重试。</p>
      </div>
    );
  }

  if (items.length === 0) {
    // F1：空态点名阻塞原因（有 N 项筛选 vs 代码搜索），并给出一键清空出口，
    // 而不是笼统的「请调整筛选条件」（用户不知道调哪个、往哪调）。
    const filterCount = activeFilterCount ?? 0;
    return (
      <div className="p-12 text-center">
        {emptyHint ? (
          <p className="text-sm text-ink-muted">{emptyHint}</p>
        ) : (
          <div className="text-ink-muted">
            <p className="text-sm">
              {filterCount > 0
                ? `当前 ${filterCount} 项筛选条件下暂无匹配的基金`
                : '暂无数据'}
            </p>
            {filterCount > 0 && (
              <>
                <p className="text-xs mt-1 text-ink-soft">
                  筛选条件可能过严，可逐项放宽或整体清空后重试。
                </p>
                {onClearFilters && (
                  <button
                    type="button"
                    onClick={onClearFilters}
                    className="mt-3 px-3 py-1.5 rounded-lg bg-paper-deep text-sm text-ink-strong hover:bg-info-tint hover:text-info transition-colors"
                  >
                    清空筛选
                  </button>
                )}
              </>
            )}
          </div>
        )}
      </div>
    );
  }

  const th = 'px-1.5 py-2';
  const td = 'px-1.5 py-1.5';

  return (
    <div className="w-full min-w-0">
      <table className="w-full table-fixed text-xs">
        <thead className="border-b border-rule-strong">
          <tr>
            <SortableHeader label="代码" field="code" currentSort={sort} currentOrder={order} onSort={onSort} align="left" />
            <th className={`${th} w-[7rem] text-left text-xs font-medium text-ink-muted`}>名称</th>
            <th className={`${th} text-left text-xs font-medium text-ink-muted`}>类型</th>
            <SortableHeader label="规模" field="size_yi" currentSort={sort} currentOrder={order} onSort={onSort} />
            <SortableHeader label="年限" field="age_years" currentSort={sort} currentOrder={order} onSort={onSort} />
            <th className={`${th} text-right text-xs font-medium text-ink-muted`}>回撤</th>
            <SortableHeader label="经理" field="mgr_experience_years" currentSort={sort} currentOrder={order} onSort={onSort} />
            <SortableHeader label="近1年" field="ret_1y" currentSort={sort} currentOrder={order} onSort={onSort} />
            <SortableHeader label="近3年" field="ret_3y" currentSort={sort} currentOrder={order} onSort={onSort} />
            <SortableHeader label="近5年" field="ret_5y" currentSort={sort} currentOrder={order} onSort={onSort} />
            {showRiskColumns && (
              <SortableHeader label="夏普" field="sharpe" currentSort={sort} currentOrder={order} onSort={onSort} tip={RISK_TIPS.sharpe} />
            )}
            {showBondColumns && <th className={`${th} text-right text-xs font-medium text-ink-muted`}>利率债</th>}
            <th className={`${th} text-center text-xs font-medium text-ink-muted`}>对比</th>
          </tr>
        </thead>
        <tbody>
          {items.map(fund => {
            const selected = isSelected(fund.code);
            const disabled = !selected && isCompareFull;
            const mgrTip = `${fund.mgr_name || '-'} / ${fund.mgr_company || '-'}`;
            // 代码搜索命中行：左侧 accent 竖条 + 浅色底，与对比选中的整行 info-tint 区分
            // （两者可以同时出现：搜索态下也能勾对比）
            const highlighted = highlightCode !== null && fund.code === highlightCode;
            return (
              <tr
                key={fund.code}
                onClick={onRowClick ? () => onRowClick(fund) : undefined}
                // H7 键盘路径：行可 Tab 聚焦，Enter/Space 打开详情（与点击同行为）。
                // 行内 Link/按钮聚焦时 keydown 会冒泡上来，用 target 判断避免双触发。
                tabIndex={onRowClick ? 0 : undefined}
                aria-label={onRowClick ? `${fund.name}（${fund.code}），回车查看这只基金的详情` : undefined}
                onKeyDown={
                  onRowClick
                    ? e => {
                        if (e.target !== e.currentTarget) return;
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          onRowClick(fund);
                        }
                      }
                    : undefined
                }
                className={`border-b border-rule transition-colors hover:bg-paper-tint focus-visible:outline-2 focus-visible:outline-accent focus-visible:outline-offset-[-2px] ${onRowClick ? 'cursor-pointer' : ''} ${selected ? 'bg-info-tint' : ''} ${highlighted ? 'bg-accent/[0.06] shadow-[inset_3px_0_0_0_var(--color-accent)]' : ''}`}
                aria-current={highlighted ? 'true' : undefined}
                data-highlighted={highlighted ? 'true' : undefined}
              >
                <td className={`${td} font-mono text-info whitespace-nowrap`}>
                  {trendEnabled ? (
                    // 代码列跳「夏普走势」独立页（方便单独输入 / 分享链接）
                    <Link
                      href={sharpeTrendHref(fund.code)}
                      onClick={e => e.stopPropagation()}
                      className="hover:underline decoration-info/60 underline-offset-2"
                      title="在独立页查看夏普走势"
                    >
                      {fund.code}
                    </Link>
                  ) : fund.code}
                </td>
                <td className={`${td} w-[7rem] text-ink-strong`}>
                  <HoverName name={fund.name} />
                </td>
                <td className={`${td} leading-tight`}>
                  <TypeCell
                    subtype={fund.market_subtype}
                    kind={marketKind}
                    inCurated={fund.in_curated}
                    showCuratedBadge={showCuratedBadge}
                  />
                </td>
                <td className={`${td} text-right tnum whitespace-nowrap`}>{fmt(fund.size_yi)}</td>
                <td className={`${td} text-right tnum whitespace-nowrap`}>{fmt(fund.age_years, 1)}</td>
                <td className={td}><DrawdownBar dd={fund.dd_3y} capPct={ddBarCapPct} /></td>
                <td className={`${td} text-right`}>
                  {/* 显示与筛选同口径（共管取最长）：否则会出现「筛了≥5年却显示3.2年」 */}
                  {(() => {
                    const yr = fund.mgr_experience_years_max ?? fund.mgr_experience_years;
                    return (
                      <div className="tnum whitespace-nowrap">{yr != null ? `${yr.toFixed(1)}年` : '-'}</div>
                    );
                  })()}
                  <div className="text-[11px] text-ink-soft truncate" title={mgrTip}>
                    {fund.mgr_name || '-'}
                  </div>
                </td>
                <td className={`${td} text-right`}>
                  <div className={`tnum whitespace-nowrap ${retColor(fund.ret_1y)}`}>{fmtRet(fund.ret_1y)}</div>
                  <div className="flex items-center justify-end gap-1 text-[11px] text-ink-soft">
                    <RankInline rank={fund.rank_1y} />
                    {fund.rank_1y?.rank != null && fund.rank_1y?.total != null && (
                      <span>{fund.rank_1y.rank}/{fund.rank_1y.total}</span>
                    )}
                  </div>
                </td>
                <td className={`${td} text-right`}>
                  <div className={`tnum whitespace-nowrap ${retColor(fund.ret_3y)}`}>{fmtRet(fund.ret_3y)}</div>
                  <div className="flex items-center justify-end gap-1 text-[11px] text-ink-soft">
                    <RankInline rank={fund.rank_3y} />
                    {fund.rank_3y?.rank != null && fund.rank_3y?.total != null && (
                      <span>{fund.rank_3y.rank}/{fund.rank_3y.total}</span>
                    )}
                  </div>
                </td>
                <td className={`${td} text-right`}>
                  <div className={`tnum whitespace-nowrap ${retColor(fund.ret_5y)}`}>{fmtRet(fund.ret_5y)}</div>
                  <div className="flex items-center justify-end gap-1 text-[11px] text-ink-soft">
                    <RankInline rank={fund.rank_5y} />
                    {fund.rank_5y?.rank != null && fund.rank_5y?.total != null && (
                      <span>{fund.rank_5y.rank}/{fund.rank_5y.total}</span>
                    )}
                  </div>
                </td>
                {showRiskColumns && (
                  <td className={`${td} text-right tnum whitespace-nowrap`}>
                    {onTrendOpen ? (
                      // 点夏普数值就地弹「夏普走势」弹框（样式与独立页一致）
                      <button
                        type="button"
                        onClick={e => { e.stopPropagation(); onTrendOpen(fund.code); }}
                        className="text-info hover:underline decoration-info/60 underline-offset-2"
                        title="查看夏普走势（弹框）"
                      >
                        {fmt(fund.sharpe)}
                      </button>
                    ) : fmt(fund.sharpe)}
                  </td>
                )}
                {showBondColumns && <td className={`${td} text-right tnum whitespace-nowrap`}>{fmt(fund.rate_bond_pct, 1, '%')}</td>}
                <td className={`${td} text-center`}>
                  <button
                    onClick={(e) => { e.stopPropagation(); onToggleCompare(fund); }}
                    disabled={disabled}
                    className={`px-1.5 py-0.5 rounded transition-colors ${
                      selected
                        ? 'bg-info text-white'
                        : disabled
                          ? 'bg-paper-deep text-ink-soft cursor-not-allowed'
                          : 'bg-paper-deep text-ink-muted hover:bg-info-tint hover:text-info'
                    }`}
                    aria-label={`对比 ${fund.name}`}
                    aria-pressed={selected}
                  >
                    {selected ? '已选' : '对比'}
                  </button>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      {showRiskColumns && (
        <p className="mt-2 text-[11px] leading-relaxed text-ink-soft">
          风险指标为近 3 年日频口径：基准取各基金业绩基准，无风险利率取 1 年定存；历史不足 250 个交易日的基金显示「-」。
        </p>
      )}
    </div>
  );
}
