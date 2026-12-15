/**
 * 股票对比表格组件
 */
'use client';

import type { ReactNode } from 'react';
import { StarIcon, XMarkIcon, TagIcon, ChartBarIcon, CalendarIcon, ArrowTrendingUpIcon, ArrowTrendingDownIcon, PresentationChartLineIcon, UsersIcon } from '@heroicons/react/24/outline';
import { CompareTableProps, DividendStockWithTechnical } from '@/lib/types';
import { useHighlights } from '@/lib/hooks';

/**
 * 「最优值」徽标：中性强调色（暖橙棕 accent），悬停可见方向，规则与 useHighlights 一致。
 * 刻意不用绿色——A 股绿=跌的联想与「好」冲突；质量绿 good-tint 留给主表的「区间内」语义。
 */
const HighlightBadge = ({ direction, children }: { direction: 'higher' | 'lower'; children: ReactNode }) => (
  <div
    className="inline-flex items-center gap-1 px-2 py-1 bg-paper-deep text-accent-deep rounded"
    title={direction === 'higher' ? '最优值：高者为优' : '最优值：低者为优'}
  >
    <StarIcon className="w-4 h-4 text-star" aria-hidden="true" />
    {children}
  </div>
);

const formatValue = (value: number | null | undefined): string => {
  if (value === null || value === undefined) return '-';
  return value.toFixed(2);
};

const formatPercent = (value: number | null | undefined): string => {
  if (value === null || value === undefined) return '-';
  return `${value.toFixed(2)}%`;
};

const formatPrice = (value: number | null | undefined): string => {
  if (value === null || value === undefined) return '-';
  return value.toFixed(2);
};

const formatDividend = (value: number | null | undefined): string => {
  if (value === null || value === undefined) return '-';
  return `每股${value.toFixed(2)}元`;
};

/**
 * 格式化金额（元 → 亿元），与 DividendTable.formatYi 对齐
 */
const formatYi = (value: number | null | undefined): string => {
  if (value === null || value === undefined) return '-';
  return `${(value / 1e8).toFixed(2)}亿元`;
};

/**
 * 格式化股东户数（户 → 万户），与 DividendTable.formatShareholderCount 对齐
 */
const formatShareholderCount = (count: number | null | undefined): string => {
  if (count === null || count === undefined) return '-';
  return `${(count / 10000).toFixed(2)}万户`;
};

export function CompareTable({ stocks, onRemove }: CompareTableProps) {
  // 计算高亮信息
  const highlights = useHighlights(stocks);

  if (stocks.length === 0) {
    return (
      <div className="text-center py-16">
        <XMarkIcon className="w-16 h-16 mx-auto text-ink-soft mb-4" />
        <h3 className="text-lg font-semibold text-ink-muted mb-2">
          暂无对比数据
        </h3>
        <p className="text-sm text-ink-soft">
          请从列表中选择 2-5 只股票进行对比
        </p>
      </div>
    );
  }

  return (
    <div className="overflow-x-auto">
      <table className="w-full text-sm">
        {/* 表头 */}
        <thead className="bg-paper-deep sticky top-0 z-10">
          <tr>
            <th className="px-4 py-3 text-left text-xs font-medium text-ink-muted uppercase tracking-wider min-w-[100px] w-[100px]">
              维度
            </th>
            {stocks.map((stock) => (
              <th key={stock.code} className="px-4 py-3 text-center min-w-[120px]">
                <div className="flex items-center justify-center gap-2">
                  <div className="font-medium text-ink-strong">{stock.name}</div>
                  <button
                    onClick={() => onRemove(stock.code)}
                    className="flex items-center gap-1 px-2 py-0.5 text-xs text-ink-muted hover:text-red-400 hover:bg-paper-tint rounded transition-colors"
                    aria-label={`移除 ${stock.name}`}
                  >
                    <XMarkIcon className="w-4 h-4" />
                    <span>移除</span>
                  </button>
                </div>
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {/* 元数据 */}
          <tr className="hover:bg-paper-tint">
            <td className="px-4 py-2 text-ink border-b border-rule">
              <div className="flex items-center gap-2">
                <TagIcon className="w-4 h-4 text-blue-400" />
                <span>代码</span>
              </div>
            </td>
            {stocks.map((stock) => (
              <td key={stock.code} className="px-4 py-2 text-center text-ink font-mono border-b border-rule">
                {stock.code}
              </td>
            ))}
          </tr>
          <tr className="hover:bg-paper-tint">
            <td className="px-4 py-2 text-ink border-b border-rule">
              <div className="flex items-center gap-2">
                <TagIcon className="w-4 h-4 text-blue-400" />
                <span>名称</span>
              </div>
            </td>
            {stocks.map((stock) => (
              <td key={stock.code} className="px-4 py-2 text-center text-ink border-b border-rule">
                {stock.name}
              </td>
            ))}
          </tr>
          <tr className="hover:bg-paper-tint">
            <td className="px-4 py-2 text-ink border-b border-rule">
              <div className="flex items-center gap-2">
                <TagIcon className="w-4 h-4 text-blue-400" />
                <span>申万行业</span>
              </div>
            </td>
            {stocks.map((stock) => (
              <td key={stock.code} className="px-4 py-2 text-center text-ink border-b border-rule">
                {stock.sw_level1 || <span className="text-ink-soft" title="行业分类未采集">未采集</span>}
              </td>
            ))}
          </tr>

          {/* 实时股息率（TTM）+ 实时价相对 M120 的偏离——「现在是不是买点」的两个决策维度，
              与主表同口径：TTM 高者为优；偏离贴近 0（≈M120）为优 */}
          <tr className="hover:bg-paper-tint">
            <td className="px-4 py-2 text-ink border-b border-rule">
              <div className="flex items-center gap-2">
                <ChartBarIcon className="w-4 h-4 text-green-400" />
                <span title="近 12 个月分红 ÷ 现价">实时股息率</span>
              </div>
            </td>
            {stocks.map((stock, idx) => {
              const ttm = stock.technical?.yield_ttm ?? null;
              const isHighlighted = highlights.ttmYieldIndex === idx && ttm !== null;
              return (
                <td key={stock.code} className="px-4 py-2 text-center border-b border-rule">
                  {ttm !== null ? (
                    isHighlighted ? (
                      <HighlightBadge direction="higher"><span className="font-mono">{formatPercent(ttm)}</span></HighlightBadge>
                    ) : (
                      <span className="font-mono text-ink">{formatPercent(ttm)}</span>
                    )
                  ) : (
                    <span className="text-ink-soft" title="实时价格未采集，TTM 未刷新">未采集</span>
                  )}
                </td>
              );
            })}
          </tr>
          <tr className="hover:bg-paper-tint">
            <td className="px-4 py-2 text-ink border-b border-rule">
              <div className="flex items-center gap-2">
                <ChartBarIcon className="w-4 h-4 text-green-400" />
                <span title="实时价 ÷ M120 − 1：贴近 0% 表示贴着 120 日均线">实时偏离M120</span>
              </div>
            </td>
            {stocks.map((stock) => {
              const technical = stock.technical;
              const deviation = technical?.realtime && technical?.m120
                ? (technical.realtime / technical.m120 - 1) * 100
                : null;
              return (
                <td key={stock.code} className="px-4 py-2 text-center border-b border-rule">
                  {deviation !== null ? (
                    <span className={`font-mono ${deviation < 0 ? 'text-down-deep' : 'text-up-deep'}`}>
                      {deviation > 0 ? '+' : ''}{deviation.toFixed(1)}%
                    </span>
                  ) : (
                    <span className="text-ink-soft" title="实时价格或 M120 未采集">未采集</span>
                  )}
                </td>
              );
            })}
          </tr>
          {/* 基础指标 */}
          <tr className="hover:bg-paper-tint">
            <td className="px-4 py-2 text-ink border-b border-rule">
              <div className="flex items-center gap-2">
                <ChartBarIcon className="w-4 h-4 text-green-400" />
                <span>3年股息率</span>
              </div>
            </td>
            {stocks.map((stock, idx) => {
              const isHighlighted = highlights.yieldIndex === idx;
              return (
                <td key={stock.code} className="px-4 py-2 text-center border-b border-rule">
                  {isHighlighted ? (
                    <HighlightBadge direction="higher"><span className="font-mono">{formatPercent(stock.avg_yield_3y)}</span></HighlightBadge>
                  ) : (
                    <span className="font-mono">{formatPercent(stock.avg_yield_3y)}</span>
                  )}
                </td>
              );
            })}
          </tr>
          <tr className="hover:bg-paper-tint">
            <td className="px-4 py-2 text-ink border-b border-rule">
              <div className="flex items-center gap-2">
                <ChartBarIcon className="w-4 h-4 text-green-400" />
                <span>昨日/M120</span>
              </div>
            </td>
            {stocks.map((stock, idx) => {
              const technical = stock.technical;
              const ratio = technical?.close && technical?.m120 ? technical.close / technical.m120 : null;
              return (
                <td key={stock.code} className="px-4 py-2 text-center border-b border-rule">
                  {ratio !== null ? (
                    <>
                      {highlights.ratioIndex === idx ? (
                        <HighlightBadge direction="lower"><span className="font-mono">{ratio.toFixed(3)}</span></HighlightBadge>
                      ) : (
                        <span className="font-mono">{ratio.toFixed(3)}</span>
                      )}
                    </>
                  ) : (
                    <span>-</span>
                  )}
                </td>
              );
            })}
          </tr>

          {/* 财务成长 */}
          <tr className="hover:bg-paper-tint">
            <td className="px-4 py-2 text-ink border-b border-rule">
              <div className="flex items-center gap-2">
                <PresentationChartLineIcon className="w-4 h-4 text-cyan-400" />
                <span>ROE</span>
              </div>
            </td>
            {stocks.map((stock, idx) => {
              const value = stock.roe;
              const isHighlighted = highlights.roeIndex === idx;
              return (
                <td key={stock.code} className="px-4 py-2 text-center border-b border-rule">
                  {value !== null && value !== undefined ? (
                    isHighlighted ? (
                      <HighlightBadge direction="higher"><span className="font-mono">{formatPercent(value)}</span></HighlightBadge>
                    ) : (
                      <span className="font-mono">{formatPercent(value)}</span>
                    )
                  ) : (
                    <span>-</span>
                  )}
                </td>
              );
            })}
          </tr>
          <tr className="hover:bg-paper-tint">
            <td className="px-4 py-2 text-ink border-b border-rule">
              <div className="flex items-center gap-2">
                <PresentationChartLineIcon className="w-4 h-4 text-cyan-400" />
                <span>扣非净利润同比</span>
              </div>
            </td>
            {stocks.map((stock, idx) => {
              const value = stock.net_profit_ex_non_recurring_yoy;
              const isHighlighted = highlights.nonRecurringYoYIndex === idx;
              return (
                <td key={stock.code} className="px-4 py-2 text-center border-b border-rule">
                  {value !== null && value !== undefined ? (
                    isHighlighted ? (
                      <HighlightBadge direction="higher"><span className="font-mono">{formatPercent(value)}</span></HighlightBadge>
                    ) : (
                      <span className="font-mono">{formatPercent(value)}</span>
                    )
                  ) : (
                    <span>-</span>
                  )}
                </td>
              );
            })}
          </tr>
          <tr className="hover:bg-paper-tint">
            <td className="px-4 py-2 text-ink border-b border-rule">
              <div className="flex items-center gap-2">
                <PresentationChartLineIcon className="w-4 h-4 text-cyan-400" />
                <span>3年CAGR</span>
              </div>
            </td>
            {stocks.map((stock, idx) => {
              const value = stock.net_profit_cagr_3y;
              const isHighlighted = highlights.cagr3yIndex === idx;
              return (
                <td key={stock.code} className="px-4 py-2 text-center border-b border-rule">
                  {value !== null && value !== undefined ? (
                    isHighlighted ? (
                      <HighlightBadge direction="higher"><span className="font-mono">{formatPercent(value)}</span></HighlightBadge>
                    ) : (
                      <span className="font-mono">{formatPercent(value)}</span>
                    )
                  ) : (
                    <span>-</span>
                  )}
                </td>
              );
            })}
          </tr>
          <tr className="hover:bg-paper-tint">
            <td className="px-4 py-2 text-ink border-b border-rule">
              <div className="flex items-center gap-2">
                <PresentationChartLineIcon className="w-4 h-4 text-cyan-400" />
                <span title="近一年分红 ÷ 净利润：60%–80% 标绿（与主表一致）">分红比例</span>
              </div>
            </td>
            {stocks.map((stock, idx) => {
              const value = stock.payout_ratio;
              // 区间内标绿（与主表同语义）；>80% 标警示——高比例常是可持续性风险，不是「越高分红越优」
              const inRange = value !== null && value !== undefined && value >= 60 && value <= 80;
              const overRange = value !== null && value !== undefined && value > 80;
              const isHighlighted = highlights.payoutRatioIndex === idx;
              return (
                <td key={stock.code} className="px-4 py-2 text-center text-ink border-b border-rule">
                  {value !== null && value !== undefined ? (
                    <>
                      {isHighlighted && (
                        <HighlightBadge direction="higher"><span className="font-mono">{formatPercent(value)}</span></HighlightBadge>
                      )}
                      {isHighlighted
                        ? null
                        : (
                          <span
                            className={`font-mono ${inRange ? 'text-good-deep font-semibold' : overRange ? 'text-warn-deep font-semibold' : ''}`}
                            title={overRange ? '分红比例 > 80%：接近全额派现，可持续性需留意' : inRange ? '60%–80%：可持续区间' : undefined}
                          >
                            {formatPercent(value)}
                          </span>
                        )}
                    </>
                  ) : (
                    <span>-</span>
                  )}
                </td>
              );
            })}
          </tr>
          <tr className="hover:bg-paper-tint">
            <td className="px-4 py-2 text-ink border-b border-rule">
              <div className="flex items-center gap-2">
                <PresentationChartLineIcon className="w-4 h-4 text-cyan-400" />
                <span>最新季度扣非</span>
              </div>
            </td>
            {stocks.map((stock) => {
              const amount = stock.latest_quarter_net_profit_ex_non_recurring;
              const yoy = stock.latest_quarter_yoy_pct;
              return (
                <td key={stock.code} className="px-4 py-2 text-center text-ink">
                  {amount !== null && amount !== undefined ? (
                    <div className="flex flex-col items-center gap-0.5">
                      {yoy !== null && yoy !== undefined ? (
                        <span className={`font-mono text-sm font-semibold ${yoy >= 0 ? 'text-up' : 'text-down'}`}>
                          {formatPercent(yoy)}
                        </span>
                      ) : (
                        <span className="font-mono text-sm text-ink-soft">同比 -</span>
                      )}
                      <span className="font-mono text-xs text-ink-muted">{formatYi(amount)}</span>
                    </div>
                  ) : (
                    <span>-</span>
                  )}
                </td>
              );
            })}
          </tr>

          {/* 股东户数 */}
          <tr className="hover:bg-paper-tint">
            <td className="px-4 py-2 text-ink border-b border-rule">
              <div className="flex items-center gap-2">
                <UsersIcon className="w-4 h-4 text-pink-400" />
                <span>股东户数</span>
              </div>
            </td>
            {stocks.map((stock) => {
              const value = stock.shareholder_count;
              return (
                <td key={stock.code} className="px-4 py-2 text-center text-ink border-b border-rule">
                  {value !== null && value !== undefined ? (
                    <span className="font-mono">{formatShareholderCount(value)}</span>
                  ) : (
                    <span>-</span>
                  )}
                </td>
              );
            })}
          </tr>

          {/* 价格波动 */}
          <tr className="hover:bg-paper-tint">
            <td className="px-4 py-2 text-ink border-b border-rule">
              <div className="flex items-center gap-2">
                <ArrowTrendingUpIcon className="w-4 h-4 text-orange-400" />
                <span>最高涨幅</span>
              </div>
            </td>
            {stocks.map((stock, idx) => {
              const highChange = stock.high_change_pct_2025;
              const isHighlighted = highlights.highChangeIndex === idx;
              return (
                <td key={stock.code} className="px-4 py-2 text-center border-b border-rule">
                  {highChange !== null && highChange !== undefined ? (
                    <>
                      {isHighlighted ? (
                        <HighlightBadge direction="higher"><span className="font-mono">{formatPercent(highChange)}</span></HighlightBadge>
                      ) : (
                        <span className="font-mono text-ink-muted">{formatPercent(highChange)}</span>
                      )}
                    </>
                  ) : (
                    <span className="text-ink-soft" title="2025 年最高涨幅未采集">未采集</span>
                  )}
                </td>
              );
            })}
          </tr>
          <tr className="hover:bg-paper-tint">
            <td className="px-4 py-2 text-ink border-b border-rule">
              <div className="flex items-center gap-2">
                <ArrowTrendingDownIcon className="w-4 h-4 text-red-400" />
                <span>最高跌幅</span>
              </div>
            </td>
            {stocks.map((stock, idx) => {
              const lowChange = stock.low_change_pct_2025;
              const isHighlighted = highlights.lowChangeIndex === idx;
              return (
                <td key={stock.code} className="px-4 py-2 text-center border-b border-rule">
                  {lowChange !== null && lowChange !== undefined ? (
                    <>
                      {isHighlighted ? (
                        <HighlightBadge direction="lower"><span className="font-mono">{formatPercent(lowChange)}</span></HighlightBadge>
                      ) : (
                        <span className="font-mono text-ink-muted">{formatPercent(lowChange)}</span>
                      )}
                    </>
                  ) : (
                    <span className="text-ink-soft" title="2025 年最高跌幅未采集">未采集</span>
                  )}
                </td>
              );
            })}
          </tr>

          {/* 历史股息率 */}
          <tr className="hover:bg-paper-tint">
            <td className="px-4 py-2 text-ink border-b border-rule">
              <div className="flex items-center gap-2">
                <CalendarIcon className="w-4 h-4 text-purple-400" />
                <span>2025年股息率</span>
              </div>
            </td>
            {stocks.map((stock, idx) => {
              const yield2025 = stock.yield_2025;
              const isHighlighted = highlights.yield2025Index === idx;
              return (
                <td key={stock.code} className="px-4 py-2 text-center text-ink border-b border-rule">
                  {yield2025 !== null && yield2025 !== undefined ? (
                    isHighlighted ? (
                      <HighlightBadge direction="higher"><span className="font-mono">{formatPercent(yield2025)}</span></HighlightBadge>
                    ) : (
                      <span className="font-mono">{formatPercent(yield2025)}</span>
                    )
                  ) : (
                    <span>-</span>
                  )}
                </td>
              );
            })}
          </tr>
          <tr className="hover:bg-paper-tint">
            <td className="px-4 py-2 text-ink border-b border-rule">
              <div className="flex items-center gap-2">
                <CalendarIcon className="w-4 h-4 text-purple-400" />
                <span>2024年股息率</span>
              </div>
            </td>
            {stocks.map((stock, idx) => {
              const yield2024 = stock.yield_2024;
              const isHighlighted = highlights.yield2024Index === idx;
              return (
                <td key={stock.code} className="px-4 py-2 text-center text-ink border-b border-rule">
                  {yield2024 !== null && yield2024 !== undefined ? (
                    isHighlighted ? (
                      <HighlightBadge direction="higher"><span className="font-mono">{formatPercent(yield2024)}</span></HighlightBadge>
                    ) : (
                      <span className="font-mono">{formatPercent(yield2024)}</span>
                    )
                  ) : (
                    <span>-</span>
                  )}
                </td>
              );
            })}
          </tr>
          <tr className="hover:bg-paper-tint">
            <td className="px-4 py-2 text-ink">
              <div className="flex items-center gap-2">
                <CalendarIcon className="w-4 h-4 text-purple-400" />
                <span>2023年股息率</span>
              </div>
            </td>
            {stocks.map((stock, idx) => {
              const yield2023 = stock.yield_2023;
              const isHighlighted = highlights.yield2023Index === idx;
              return (
                <td key={stock.code} className="px-4 py-2 text-center text-ink">
                  {yield2023 !== null && yield2023 !== undefined ? (
                    isHighlighted ? (
                      <HighlightBadge direction="higher"><span className="font-mono">{formatPercent(yield2023)}</span></HighlightBadge>
                    ) : (
                      <span className="font-mono">{formatPercent(yield2023)}</span>
                    )
                  ) : (
                    <span>-</span>
                  )}
                </td>
              );
            })}
          </tr>
        </tbody>
      </table>
    </div>
  );
}
