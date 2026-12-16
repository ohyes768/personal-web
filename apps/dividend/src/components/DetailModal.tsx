/**
 * 详情弹框组件
 * 共享组件，支持三种详情类型：季度详情、板块/行业、年度详情
 */
'use client';

import { Modal } from './shared-ui/Modal';
import { Button } from './shared-ui/Button';
import { useState, useEffect, useCallback, useMemo } from 'react';
import { dividendApi } from '@/lib/api';
import {
  ComposedChart,
  Bar,
  Line,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  Legend,
  ResponsiveContainer,
} from 'recharts';
import type { DividendStock, BoardInfo, BoardInfoResponse } from '@/lib/types';

export interface DetailModalProps {
  isOpen: boolean;
  onClose: () => void;
  type: 'quarterly' | 'sector' | 'yearly' | 'volatility' | null;
  stock: DividendStock | null;
}

const formatValue = (value: number | null | undefined): string => {
  if (value === null || value === undefined) return '-';
  return value.toFixed(2);
};

// 后端错误里可能带上接口路径（如「请先调用 /board/refresh」），对用户是无意义的内部信息：
// 映射成用户可读文案，并指向真正能恢复数据的入口（右上角「数据更新」抽屉）
const friendlyLoadError = (raw: string): string => {
  if (raw.includes('board/refresh') || raw.includes('请先调用')) {
    return '板块数据尚未更新：请先在页面右上角「数据更新」里刷新行业板块，再重试';
  }
  return raw;
};

// 缓存相关配置
const CACHE_KEY_PREFIX = 'dividend-board-info-';
const CACHE_DURATION = 24 * 60 * 60 * 1000; // 1天（毫秒）

export function DetailModal({ isOpen, onClose, type, stock }: DetailModalProps) {
  const [stockInfo, setBoardInfo] = useState<BoardInfo | null>(null);
  const [stockDetail, setStockDetail] = useState<DividendStock | null>(null);
  const [loading, setLoading] = useState(false);
  // 加载失败（此前只 console.error，UI 误显示「暂无数据」）：展示错误 + 重试
  const [loadError, setLoadError] = useState<string | null>(null);
  const [retryKey, setRetryKey] = useState(0);

  // 从 localStorage 读取缓存
  const getCache = useCallback((code: string): BoardInfo | null => {
    try {
      const cached = localStorage.getItem(`${CACHE_KEY_PREFIX}${code}`);
      if (!cached) return null;

      const data: BoardInfo & { timestamp: number } = JSON.parse(cached);
      const now = Date.now();

      // 检查缓存是否过期
      if (now - data.timestamp > CACHE_DURATION) {
        localStorage.removeItem(`${CACHE_KEY_PREFIX}${code}`);
        return null;
      }

      const { timestamp, ...info } = data;
      return info;
    } catch {
      return null;
    }
  }, []);

  // 保存到 localStorage
  const setCache = useCallback((info: BoardInfo) => {
    try {
      const data = { ...info, timestamp: Date.now() };
      localStorage.setItem(`${CACHE_KEY_PREFIX}${info.code}`, JSON.stringify(data));
    } catch (err) {
      console.error('Failed to save cache:', err);
    }
  }, []);

  const retryLoad = useCallback(() => {
    setLoadError(null);
    setRetryKey(k => k + 1);
  }, []);

  // 弹框类型/股票变化时重置错误态
  useEffect(() => {
    setLoadError(null);
  }, [isOpen, stock, type]);

  // 获取股票信息
  useEffect(() => {
    if (!isOpen || !stock || type !== 'sector') {
      return;
    }

    // 先检查缓存
    const cached = getCache(stock.code);
    if (cached) {
      setBoardInfo(cached);
      return;
    }

    // 从 API 获取
    setLoading(true);
    dividendApi.getBoardInfo({ code: stock.code })
      .then((response: BoardInfoResponse) => {
        if (response.items.length > 0) {
          const info = response.items[0];
          setBoardInfo(info);
          setCache(info);
        }
      })
      .catch((err: unknown) => {
        console.error('Failed to fetch stock info:', err);
        setLoadError(err instanceof Error ? err.message : '板块信息加载失败');
      })
      .finally(() => {
        setLoading(false);
      });
  }, [isOpen, stock, type, retryKey, getCache, setCache]);

  // 获取股票详情（分红历史）
  useEffect(() => {
    if (!isOpen || !stock || type !== 'quarterly') {
      setStockDetail(null);
      return;
    }

    setLoading(true);
    dividendApi.getStockDetail(stock.code)
      .then((response) => {
        setStockDetail(response.data);
      })
      .catch((err: unknown) => {
        console.error('Failed to fetch stock detail:', err);
        setLoadError(err instanceof Error ? err.message : '分红数据加载失败');
      })
      .finally(() => {
        setLoading(false);
      });
  }, [isOpen, stock, type, retryKey]);

  if (!stock || !type) return null;

  const getModalTitle = () => {
    const titles = {
      quarterly: '季度股息率详情',
      sector: '板块',
      yearly: '年度详情',
      volatility: '价格波动详情',
    };
    return `${stock.name} (${stock.code}) - ${titles[type]}`;
  };

  const renderQuarterlyContent = () => {
    const history = stockDetail?.dividend_history ?? stock?.dividend_history ?? null;

    if (loading) {
      // 与主表同语言的骨架占位，替代一行文字（避免弹框内容加载后跳变）
      return (
        <div className="py-4 space-y-2.5 animate-pulse" aria-busy="true" aria-label="加载中">
          <div className="h-5 bg-paper-deep rounded w-1/3" />
          <div className="h-4 bg-paper-tint rounded w-2/3" />
          <div className="h-24 bg-paper-tint rounded" />
        </div>
      );
    }

    if (loadError) {
      return (
        <div className="py-8 text-center">
          <p className="text-sm text-bad-deep">加载失败：{friendlyLoadError(loadError)}</p>
          <button
            type="button"
            onClick={retryLoad}
            className="mt-3 px-4 py-1.5 rounded text-sm font-medium bg-bad text-white hover:opacity-90 transition-opacity"
          >
            重试
          </button>
        </div>
      );
    }

    if (!history || history.length === 0) {
      // 逐次分红未收录时回退显示年度分红（列表里的 3 年股息率就来自这里），
      // 避免「列表有 6.7%、点开却空」的信任断裂。
      const annualYears = [
        { year: 2025, dividend: stock.dividend_2025, yieldPct: stock.yield_2025, count: stock.dividend_count_2025 },
        { year: 2024, dividend: stock.dividend_2024, yieldPct: stock.yield_2024, count: stock.dividend_count_2024 },
        { year: 2023, dividend: stock.dividend_2023, yieldPct: stock.yield_2023, count: stock.dividend_count_2023 },
      ].filter((r) => r.dividend != null || r.yieldPct != null);
      if (annualYears.length > 0) {
        return (
          <div className="py-4">
            <p className="text-xs text-ink-muted mb-3">逐次分红记录未收录，以下为年度分红数据。</p>
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-rule text-left text-xs text-ink-muted">
                  <th className="py-1.5 font-medium">年度</th>
                  <th className="py-1.5 font-medium text-right">每股分红（元）</th>
                  <th className="py-1.5 font-medium text-right">分红次数</th>
                  <th className="py-1.5 font-medium text-right">年度股息率</th>
                </tr>
              </thead>
              <tbody>
                {annualYears.map((r) => (
                  <tr key={r.year} className="border-b border-rule/60">
                    <td className="py-1.5">{r.year}</td>
                    <td className="py-1.5 text-right font-mono">{r.dividend != null ? r.dividend.toFixed(2) : '—'}</td>
                    <td className="py-1.5 text-right font-mono">{r.count ?? '—'}</td>
                    <td className="py-1.5 text-right font-mono">{r.yieldPct != null ? `${r.yieldPct.toFixed(2)}%` : '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        );
      }
      return <div className="flex items-center justify-center py-8 text-gray-400">暂无分红数据</div>;
    }

    // 按除权除息日期升序排列（ oldest first for chart )
    const sortedHistory = [...history].sort(
      (a, b) => new Date(a.ex_date).getTime() - new Date(b.ex_date).getTime()
    );

    // 生成 36 个月滚动窗口时间序列（从当前月往前 35 个月）。
    // 此前硬编码 2023-01~2025-12：进入 2026 后图表永远缺最新月份。
    // 年度股息率后端只采集 4 个日历年（yield_2022~2025），窗口内更早的月份折线留空。
    const now = new Date();
    const months: string[] = [];
    for (let i = 35; i >= 0; i--) {
      const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
      months.push(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`);
    }

    // 只保留窗口内的分红数据
    const windowStart = new Date(now.getFullYear(), now.getMonth() - 35, 1).getTime();
    const recentHistory = sortedHistory.filter(
      (item) => new Date(item.ex_date).getTime() >= windowStart
    );

    // 构建月份到股息数据的映射
    const dividendByMonth: Record<string, number> = {};
    recentHistory.forEach((item) => {
      const monthKey = item.ex_date.slice(0, 7); // YYYY-MM
      dividendByMonth[monthKey] = item.ratio;
    });

    // 获取某年股息率（后端只采集 2022-2025，超出范围返回 null，折线断开）
    const getYearlyYield = (year: number): number | null => {
      const key = `yield_${year}` as keyof DividendStock;
      return stock?.[key] as number | null;
    };

    // chart data - 36个月滚动窗口，年度股息率作为折线
    const chartData = months.map((month) => {
      const year = parseInt(month.slice(0, 4));
      const monthlyYield = getYearlyYield(year);
      return {
        month,
        ratio: dividendByMonth[month] || 0,
        yearlyYield: monthlyYield ?? null,
      };
    });

    // 最近的5条记录用于展示（过滤掉2022年财年的记录）
    const recentItems = recentHistory.filter(item => item.fiscal_year >= 2023).slice(-5).reverse();

    return (
      <div className="space-y-6">
        {/* 柱状+折线组合图 */}
        <div className="bg-gray-800/50 rounded-lg p-4">
          <h3 className="text-sm font-semibold text-gray-200 mb-3">分红派息趋势</h3>
          <ResponsiveContainer width="100%" height={200}>
            <ComposedChart data={chartData} margin={{ top: 5, right: 20, bottom: 5, left: 0 }}>
              <CartesianGrid strokeDasharray="3 3" stroke="#E8E3D8" />
              <XAxis
                dataKey="month"
                tick={{ fill: '#6B6864', fontSize: 10, textAnchor: 'end' }}
                tickFormatter={(val) => val.replace('-', '.')} // YYYY.MM
                angle={-45}
                height={60}
                interval={2}
              />
              <YAxis
                yAxisId="left"
                tick={{ fill: '#6B6864', fontSize: 11 }}
                tickFormatter={(val) => `${val}元`}
              />
              <YAxis
                yAxisId="right"
                orientation="right"
                tick={{ fill: '#6B6864', fontSize: 11 }}
                tickFormatter={(val) => `${val}%`}
              />
              <Tooltip
                contentStyle={{ backgroundColor: '#FFFFFF', border: '1px solid #E8E3D8', borderRadius: '6px' }}
                labelStyle={{ color: '#1F1E1B' }}
                formatter={(value, name) => {
                  if (name === '每股派息') {
                    return [`${value} 元/股`, '每股派息'];
                  }
                  return [`${value}%`, '年度股息率'];
                }}
                labelFormatter={(label) => `月份: ${label}`}
              />
              <Legend />
              <Bar dataKey="ratio" name="每股派息" yAxisId="left" fill="#C9951F" radius={[2, 2, 0, 0]} />
              <Line type="stepAfter" dataKey="yearlyYield" name="年度股息率" yAxisId="right" stroke="#3F7D58" strokeWidth={2} dot={{ fill: '#3F7D58', r: 2 }} connectNulls={false} />
            </ComposedChart>
          </ResponsiveContainer>
        </div>

        {/* 明细表格 */}
        <div className="bg-gray-800/50 rounded-lg p-4">
          <h3 className="text-sm font-semibold text-gray-200 mb-3">分红明细</h3>
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-gray-700">
                  <th className="text-left py-2 text-gray-400 font-medium">除权除息日</th>
                  <th className="text-left py-2 text-gray-400 font-medium">财年</th>
                  <th className="text-right py-2 text-gray-400 font-medium">派息 (元/股)</th>
                  <th className="text-right py-2 text-gray-400 font-medium">单次股息率</th>
                  <th className="text-right py-2 text-gray-400 font-medium">年度股息率</th>
                </tr>
              </thead>
              <tbody>
                {recentItems.map((item, idx) => {
                  // 用财年获取平均价和年度股息率（2022年数据不全，跳过年度股息率）
                  const fiscalYear = item.fiscal_year;
                  const avgPriceKey = `avg_price_${fiscalYear}` as keyof DividendStock;
                  const yieldKey = `yield_${fiscalYear}` as keyof DividendStock;
                  const avgPrice = stock?.[avgPriceKey] as number | null;
                  const yearlyYield = fiscalYear >= 2023 ? (stock?.[yieldKey] as number | null) : null;
                  const singleYield = avgPrice ? ((item.ratio / avgPrice) * 100).toFixed(2) : null;
                  return (
                    <tr key={idx} className="border-b border-gray-700/50 hover:bg-gray-700/20">
                      <td className="py-2 text-gray-300">{item.ex_date}</td>
                      <td className="py-2 text-gray-300">{item.fiscal_year}年</td>
                      <td className="py-2 text-right text-amber-400 font-semibold">{item.ratio}</td>
                      <td className="py-2 text-right text-green-400">{singleYield !== null ? `${singleYield}%` : '-'}</td>
                      <td className="py-2 text-right text-blue-400">{yearlyYield !== null ? `${yearlyYield.toFixed(2)}%` : '-'}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      </div>
    );
  };

  const renderSectorContent = () => {
    // 概念板块和行业板块从 stockInfo 获取（点击板块时才获取）
    const conceptBoards = stockInfo?.concept_board
      ? stockInfo.concept_board.split(/[,;]+/).map((b) => b.trim()).filter(Boolean)
      : [];
    const industryBoards = stockInfo?.industry_board
      ? stockInfo.industry_board.split(/[,;]+/).map((b) => b.trim()).filter(Boolean)
      : [];

    return (
      <div className="space-y-6">
        {/* 概念板块 */}
        {loading && (
          // 与季度详情同一语言的骨架占位
          <div className="py-4 space-y-2.5 animate-pulse" aria-busy="true" aria-label="加载板块信息">
            <div className="h-5 bg-paper-deep rounded w-1/4" />
            <div className="h-16 bg-paper-tint rounded" />
            <div className="h-16 bg-paper-tint rounded" />
          </div>
        )}

        {!loading && loadError && (
          <div className="py-4 text-center">
            <p className="text-sm text-bad-deep">加载失败：{friendlyLoadError(loadError)}</p>
            <button
              type="button"
              onClick={retryLoad}
              className="mt-3 px-4 py-1.5 rounded text-sm font-medium bg-bad text-white hover:opacity-90 transition-opacity"
            >
              重试
            </button>
          </div>
        )}

        {!loading && !loadError && conceptBoards.length > 0 && (
          <div>
            <h3 className="text-base font-semibold text-gray-200 mb-3">概念板块</h3>
            <div className="flex flex-wrap gap-2">
              {conceptBoards.map((board, index) => (
                <span
                  key={index}
                  className="px-3 py-1.5 bg-info-tint border border-info text-info rounded-full text-sm"
                >
                  {board}
                </span>
              ))}
            </div>
          </div>
        )}

        {/* 行业板块 */}
        {!loading && !loadError && industryBoards.length > 0 && (
          <div>
            <h3 className="text-base font-semibold text-gray-200 mb-3">行业板块</h3>
            <div className="flex flex-wrap gap-2">
              {industryBoards.map((board, index) => (
                <span
                  key={index}
                  className="px-3 py-1.5 bg-info-tint border border-info text-info rounded-full text-sm"
                >
                  {board}
                </span>
              ))}
            </div>
          </div>
        )}

        {!loading && !loadError && conceptBoards.length === 0 && industryBoards.length === 0 && (
          <p className="text-sm text-gray-400">暂无板块信息</p>
        )}
      </div>
    );
  };

  const renderYearlyContent = () => {
    const years = [
      {
        name: '2025',
        dividend: stock.dividend_2025,
        count: stock.dividend_count_2025,
        yield: stock.yield_2025,
        avgPrice: stock.avg_price_2025,
      },
      {
        name: '2024',
        dividend: stock.dividend_2024,
        count: stock.dividend_count_2024,
        yield: stock.yield_2024,
        avgPrice: stock.avg_price_2024,
      },
      {
        name: '2023',
        dividend: stock.dividend_2023,
        count: stock.dividend_count_2023,
        yield: stock.yield_2023,
        avgPrice: stock.avg_price_2023,
      },
    ];

    return (
      <div className="grid grid-cols-3 gap-3">
        {years.map((y) => (
          <div
            key={y.name}
            className="bg-gray-800 border border-gray-700 rounded-lg p-4 text-center"
          >
            <div className="text-sm font-semibold text-gray-200 mb-3">{y.name}年</div>
            <div className="space-y-2">
              <div>
                <div className="text-xs text-gray-400 mb-1">平均价</div>
                <div className="text-base font-semibold text-gray-100">
                  {y.avgPrice ? `¥${formatValue(y.avgPrice)}` : '-'}
                </div>
              </div>
              <div>
                <div className="text-xs text-gray-400 mb-1">分红金额</div>
                <div className="text-base font-semibold text-gray-100">
                  {y.dividend ? `¥${formatValue(y.dividend)}` : '-'}
                </div>
              </div>
              <div>
                <div className="text-xs text-gray-400 mb-1">分红次数</div>
                <div className="text-base font-semibold text-gray-100">
                  {y.count ?? '-'}
                </div>
              </div>
              <div>
                <div className="text-xs text-gray-400 mb-1">股息率</div>
                <div className="text-base font-semibold text-green-400">
                  {y.yield ? `${formatValue(y.yield)}%` : '-'}
                </div>
              </div>
            </div>
          </div>
        ))}
      </div>
    );
  };

  const renderVolatilityContent = () => {
    const priceCards = [
      { label: '2025最高价', value: stock.high_price_2025 },
      { label: '2025最低价', value: stock.low_price_2025 },
      { label: '2025平均价', value: stock.avg_price_2025 },
      { label: '近3年平均价', value: stock.avg_price_3y },
    ];

    const changeCards = [
      { label: '最高涨幅', value: stock.high_change_pct_2025, isPositive: true },
      { label: '最高跌幅', value: stock.low_change_pct_2025, isPositive: false },
    ];

    return (
      <div className="space-y-6">
        {/* 价格卡片 */}
        <div>
          <h3 className="text-base font-semibold text-gray-200 mb-3">价格信息</h3>
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
            {priceCards.map((card) => (
              <div key={card.label} className="bg-gray-800 border border-gray-700 rounded-lg p-4 text-center">
                <div className="text-sm text-gray-400 mb-1">{card.label}</div>
                <div className="text-lg font-semibold text-gray-100">
                  {card.value !== null && card.value !== undefined ? `¥${formatValue(card.value)}` : '-'}
                </div>
              </div>
            ))}
          </div>
        </div>

        {/* 涨跌幅卡片 */}
        <div>
          <h3 className="text-base font-semibold text-gray-200 mb-3">波动幅度</h3>
          <div className="grid grid-cols-2 gap-3">
            {changeCards.map((card) => (
              <div
                key={card.label}
                className={`rounded-lg p-4 text-center border ${
                  card.isPositive
                    ? 'bg-up-tint/40 border-up'
                    : 'bg-down-tint/40 border-down'
                }`}
              >
                <div className="text-sm text-gray-400 mb-1">{card.label}</div>
                <div
                  className={`text-lg font-semibold ${
                    card.isPositive
                      ? 'text-up'
                      : 'text-down'
                  }`}
                >
                  {card.value !== null && card.value !== undefined
                    ? `${formatValue(card.isPositive ? card.value : -card.value)}%`
                    : '-'}
                </div>
              </div>
            ))}
          </div>
        </div>
      </div>
    );
  };

  const renderContent = () => {
    switch (type) {
      case 'quarterly':
        return renderQuarterlyContent();
      case 'sector':
        return renderSectorContent();
      case 'yearly':
        return renderYearlyContent();
      case 'volatility':
        return renderVolatilityContent();
      default:
        return null;
    }
  };

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title={getModalTitle()}
      size="md"
      className={(type === 'yearly' || type === 'quarterly' || type === 'volatility' || type === 'sector') ? (type === 'quarterly' ? '!max-w-[700px]' : '!max-w-[600px]') : ''}
    >
      {renderContent()}
    </Modal>
  );
}
