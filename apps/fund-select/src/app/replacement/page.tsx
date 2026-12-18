/**
 * 持仓体检展示页（/funds/replacement，只读）
 *
 * - 顶部：返回首页 + 标题 + 公共导航（与夏普走势同模式，不套 FundsHeader）
 * - 总览卡：本周快照状态（正式/预览）、检查只数、失败只数、新候选数
 * - 持仓健康表：排名分位、3/6月差距、连续周数；落后标警色，consider_replace 标红
 * - 周趋势：每只基金最近 12 周的 status/streak 迷你时间线
 * - 候选参考：三分法股基筛选指标靠前且不在观察名单的基金（标注为筛选数据，非交易建议）
 *
 * 只读页面：不触发刷新/计分；数据口径与 fund-replacement-review skill 一致。
 */
'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import Link from 'next/link';
import { Cog6ToothIcon } from '@heroicons/react/24/outline';

import { FundsNavigation } from '@/components/FundsNavigation';
import { SchedulerDialog } from '@/components/SchedulerDialog';
import {
  fetchReplacementWeekly,
  fetchStockCandidates,
  STATUS_LABEL,
  type ReplacementFund,
  type ReplacementWeekly,
  type StockScreenRow,
} from '@/lib/replacement';

const STATUS_CELL: Record<string, string> = {
  normal: 'text-ink-muted',
  watch: 'text-amber-600 font-medium',
  consider_replace: 'text-red-600 font-semibold',
  preview: 'text-ink-muted',
  unavailable: 'text-ink-muted',
};

const DOT: Record<string, string> = {
  normal: 'bg-emerald-500',
  watch: 'bg-amber-500',
  consider_replace: 'bg-red-500',
  // 预览周不计分：空心圆与正式周区分，仍清晰可见
  preview: 'border border-ink-muted bg-transparent',
  unavailable: 'bg-gray-400',
  // 回填点（东财口径，仅展示）：实心但带虚线描边，与正式点区分
  backfill: 'bg-emerald-400 ring-1 ring-dashed ring-ink-muted',
};

function fmt(value: number | null | undefined, digits = 2, suffix = ''): string {
  if (value === null || value === undefined) return '—';
  return `${value > 0 ? '+' : ''}${value.toFixed(digits)}${suffix}`;
}

function pct(value: number | null | undefined): string {
  return value === null || value === undefined ? '—' : `${value.toFixed(1)}%`;
}

/** 排名分位 → 前/后语义：≤50% 显示「前 X%」，>50% 显示「后 Y%」（Y=100-X，标警示色） */
function rankPct(value: number | null | undefined): { text: string; tone: string } {
  if (value === null || value === undefined) return { text: '—', tone: '' };
  if (value <= 50) return { text: `前 ${value.toFixed(1)}%`, tone: '' };
  const tail = (100 - value).toFixed(1);
  const tone = value >= 90 ? 'text-red-600' : 'text-amber-600';
  return { text: `后 ${tail}%`, tone };
}

function OverviewCard({ data }: { data: ReplacementWeekly }) {
  const items = [
    { label: '快照周', value: data.week || '—' },
    { label: '快照类型', value: data.preview ? '本周实时 · 周六正式记账' : '周六已正式记账' },
    { label: '检查持仓', value: `${data.total} 只` },
    { label: '取数失败', value: `${data.failed} 只` },
    { label: '新候选', value: data.new_candidates > 0 ? `${data.new_candidates} 只` : '无' },
  ];
  return (
    <div className="grid grid-cols-2 sm:grid-cols-5 gap-2">
      {items.map(item => (
        <div key={item.label} className="rounded-lg border border-rule bg-paper-card px-3 py-2">
          <div className="text-xs text-ink-muted">{item.label}</div>
          <div className="text-sm font-medium text-ink-strong mt-0.5">{item.value}</div>
        </div>
      ))}
    </div>
  );
}

function HealthTable({ funds }: { funds: ReplacementFund[] }) {
  // 长窗口数据是每日批量刷新，同批次截止日相同：取任一行展示一次即可
  const latestLongTermAsOf = funds.find(f => f.long_term.rank_as_of)?.long_term.rank_as_of ?? null;
  return (
    <div className="overflow-x-auto rounded-lg border border-rule bg-paper-card">
      <table className="w-full text-sm">
        <thead>
          <tr className="border-b border-rule text-left text-xs text-ink-muted">
            <th className="px-3 py-2 font-medium">基金</th>
            <th
              className="px-3 py-2 font-medium"
              title="近3月收益在同类基金中的排名百分位（雪球阶段业绩·近3月）。分位越高越差：74.3% 表示排在同类后 1/3，与 3月跑输基准同时成立才算「落后」。截止日见行内小字"
            >
              近3月同类分位
            </th>
            <th className="px-3 py-2 font-medium">3月差距</th>
            <th className="px-3 py-2 font-medium">6月差距</th>
            <th className="px-3 py-2 font-medium" title="近1年收益与雪球同类排名分位（长窗口选基口径，仅参考；每日批量刷新，截止日统一见页面底部）">
              近1年
            </th>
            <th className="px-3 py-2 font-medium" title="近3年收益与雪球同类排名分位（长窗口选基口径，仅参考；每日批量刷新，截止日统一见页面底部）">
              近3年
            </th>
            <th className="px-3 py-2 font-medium">连续周</th>
            <th className="px-3 py-2 font-medium">状态</th>
          </tr>
        </thead>
        <tbody>
          {funds.map(fund => {
            const row = fund.current;
            const lt = fund.long_term;
            return (
              <tr key={fund.code} className="border-b border-rule/50 last:border-b-0">
                <td className="px-3 py-2">
                  {/* 跳股基筛选页并锁定单只（search_code 契约：列表只显示这一只，点行开抽屉） */}
                  <Link
                    href={`/stock?search_code=${fund.code}`}
                    className="block font-medium text-ink-strong hover:text-info transition-colors"
                    title={`在股基筛选页查看 ${row.name}`}
                  >
                    {row.name}
                  </Link>
                  <Link
                    href={`/stock?search_code=${fund.code}`}
                    className="text-xs text-ink-muted hover:text-info transition-colors font-mono"
                  >
                    {fund.code}
                  </Link>
                </td>
                <td className="px-3 py-2">
                  <div><span className={rankPct(row.rank_pct).tone}>{rankPct(row.rank_pct).text}</span></div>
                  {row.nav_date && <div className="text-[11px] text-ink-muted">截至 {row.nav_date}</div>}
                </td>
                <td className={`px-3 py-2 ${(row.gap_3m_pp ?? 0) < 0 ? 'text-amber-600' : 'text-ink-muted'}`}>
                  {fmt(row.gap_3m_pp)} pp
                </td>
                <td className={`px-3 py-2 ${(row.gap_6m_pp ?? 0) < 0 ? 'text-amber-600' : 'text-ink-muted'}`}>
                  {fmt(row.gap_6m_pp)} pp
                </td>
                <td className="px-3 py-2 whitespace-nowrap">
                  <div>{fmt(lt.ret_1y)}% <span className={"text-xs " + rankPct(lt.rank_1y_pct).tone}>· {rankPct(lt.rank_1y_pct).text}</span></div>
                </td>
                <td className="px-3 py-2 whitespace-nowrap">
                  <div>{fmt(lt.ret_3y)}% <span className={"text-xs " + rankPct(lt.rank_3y_pct).tone}>· {rankPct(lt.rank_3y_pct).text}</span></div>
                </td>
                <td className="px-3 py-2">{row.streak > 0 ? `${row.streak} 周` : '—'}</td>
                <td className={`px-3 py-2 ${STATUS_CELL[row.status] ?? ''}`}>
                  {STATUS_LABEL[row.status] ?? row.status}
                  {row.new_candidate && <span className="ml-1 text-red-600">·新</span>}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <div className="px-3 py-2 text-xs text-ink-muted border-t border-rule/50">
        近3月同类分位 = 近3月收益在同类基金中的排名百分位（雪球），越高越差，截至行内标注日期；
        近1年/近3年 = 长窗口收益 + 同类排名分位（每日批量刷新{latestLongTermAsOf ? `，截至 ${latestLongTermAsOf}` : ''}），选基口径仅参考。
      </div>
    </div>
  );
}

function TrendTimeline({ fund }: { fund: ReplacementFund }) {
  return (
    <div className="flex items-center gap-2 text-sm py-1.5 border-b border-rule/50 last:border-b-0">
      <div className="min-w-0 flex-1 truncate text-ink-strong">{fund.current.name}</div>
      <div className="flex items-center gap-1" title="最近 12 周（左旧右新）">
        {fund.trend.length === 0 && <span className="text-xs text-ink-muted">暂无历史</span>}
        {[...fund.trend].sort((a, b) => a.week.localeCompare(b.week)).map(point => (
          <span
            key={point.week}
            className={`inline-block w-2.5 h-2.5 rounded-full ${DOT[point.status] ?? 'bg-gray-300'}${point.backfill ? ' opacity-70' : ''}`}
            title={`${point.week}：${point.backfill ? '回填·东财口径，' : ''}${STATUS_LABEL[point.status] ?? point.status}，连续 ${point.streak} 周`}
          />
        ))}
      </div>
      <div className="text-xs text-ink-muted w-16 text-right">
        {fund.current.streak > 0 ? `连续 ${fund.current.streak} 周` : ''}
      </div>
    </div>
  );
}

function CandidateTable({ candidates }: { candidates: StockScreenRow[] }) {
  if (candidates.length === 0) {
    return <div className="text-sm text-ink-muted px-1 py-2">暂无符合条件（指标靠前且不在观察名单）的候选。</div>;
  }
  return (
    <div className="overflow-x-auto rounded-lg border border-rule bg-paper-card">
      <table className="w-full text-sm">
        <thead>
          <tr className="border-b border-rule text-left text-xs text-ink-muted">
            <th className="px-3 py-2 font-medium">基金</th>
            <th className="px-3 py-2 font-medium">近3月</th>
            <th className="px-3 py-2 font-medium">近6月</th>
            <th className="px-3 py-2 font-medium">夏普</th>
          </tr>
        </thead>
        <tbody>
          {candidates.map(row => (
            <tr key={row.code} className="border-b border-rule/50 last:border-b-0">
              <td className="px-3 py-2">
                <div className="font-medium text-ink-strong">{row.name}</div>
                <div className="text-xs text-ink-muted">{row.code}</div>
              </td>
              <td className="px-3 py-2">{fmt(row.mr_ret_3m)}%</td>
              <td className="px-3 py-2">{fmt(row.mr_ret_6m)}%</td>
              <td className="px-3 py-2">{row.sharpe === null ? '—' : row.sharpe.toFixed(2)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="px-3 py-2 text-xs text-ink-muted border-t border-rule/50">
        以上为三分法股基筛选数据（按夏普降序、剔除观察名单持仓），非交易建议。
      </div>
    </div>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="mt-5">
      <h2 className="text-sm font-semibold text-ink-strong mb-2">{title}</h2>
      {children}
    </section>
  );
}

export default function ReplacementPage() {
  const [data, setData] = useState<ReplacementWeekly | null>(null);
  const [candidates, setCandidates] = useState<StockScreenRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const [schedulerOpen, setSchedulerOpen] = useState(false);

  const load = useCallback(() => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setLoading(true);
    setError(null);
    Promise.all([fetchReplacementWeekly(controller.signal), fetchStockCandidates(controller.signal)])
      .then(([weekly, rows]) => {
        setData(weekly);
        setCandidates(rows);
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        setError(err instanceof Error ? err.message : '加载失败');
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
  }, []);

  useEffect(load, [load]);

  // 候选：按夏普降序、剔除观察名单（当前持仓），取前 5
  const displayCandidates = useMemo(() => {
    if (!data) return [];
    const held = new Set(data.funds.map(f => f.code));
    return candidates
      .filter(row => row.sharpe !== null && !held.has(row.code))
      .sort((a, b) => (b.sharpe ?? 0) - (a.sharpe ?? 0))
      .slice(0, 5);
  }, [candidates, data]);

  const laggardCount = data?.funds.filter(f => ['watch', 'consider_replace'].includes(f.current.status)).length ?? 0;

  return (
    <main className="min-h-screen pb-20">
      <header className="border-b border-rule bg-paper-card sticky top-0 z-30">
        <div className="max-w-[1400px] mx-auto px-3 sm:px-4 py-3 flex items-center justify-between gap-3">
          <div className="min-w-0 flex-1">
            <a href="/" className="text-xs text-ink-muted hover:text-ink-strong transition-colors">
              ← 返回首页
            </a>
            <h1 className="text-lg font-semibold text-ink-strong mt-0.5">
              持仓体检
              {laggardCount > 0 && (
                <span className="ml-2 text-xs font-normal text-amber-600">{laggardCount} 只落后</span>
              )}
            </h1>
            <div className="mt-1">
              <FundsNavigation active="replacement" />
            </div>
          </div>
          <button
            type="button"
            onClick={() => setSchedulerOpen(true)}
            aria-label="定时任务"
            title="定时任务（持仓体检：每周六 11:45 自动执行）"
            aria-haspopup="dialog"
            className="inline-flex h-10 shrink-0 items-center justify-center gap-1.5 px-2 rounded-lg text-sm text-ink-muted transition-colors hover:bg-paper-deep hover:text-info focus-visible:outline-2 focus-visible:outline-info"
          >
            <Cog6ToothIcon aria-hidden="true" className="h-5 w-5" />
            <span className="hidden md:inline">定时任务</span>
          </button>
        </div>
        {schedulerOpen && <SchedulerDialog onClose={() => setSchedulerOpen(false)} />}
      </header>

      <div className="max-w-[1400px] mx-auto px-3 sm:px-4 pt-4">
        {loading && <div className="text-sm text-ink-muted px-1 py-8 text-center">加载中…</div>}
        {error && (
          <div className="text-sm text-red-600 px-1 py-8 text-center">
            {error}
            <button className="ml-2 underline" onClick={load}>重试</button>
          </div>
        )}
        {!loading && !error && data && (
          <>
            <OverviewCard data={data} />
            <Section title="持仓健康（最新快照，落后 = 分位后1/3 且 3月跑输基准）">
              <HealthTable funds={data.funds} />
            </Section>
            <Section title="周趋势（最近 12 周，圆点颜色 = 状态）">
              <div className="rounded-lg border border-rule bg-paper-card px-3 py-1">
                {data.funds.map(fund => <TrendTimeline key={fund.code} fund={fund} />)}
              </div>
            </Section>
            <Section title="候选参考">
              <CandidateTable candidates={displayCandidates} />
            </Section>
            <p className="mt-4 text-xs text-ink-muted">
              你打开页面看到的是实时快照；「连续落后」只在每周六 11:45（北京时间）正式记账，实时快照不记账。
              连续 4 周落后且近半年跑输基准才记「考虑换出」。本页为只读展示，不构成交易建议。
            </p>
          </>
        )}
      </div>
    </main>
  );
}
