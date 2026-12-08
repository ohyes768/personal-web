/**
 * 共享顶部 header：左侧「← 返回首页 + 标题」+ 中部 tab 导航
 * （债基·雪球三分法 | 股基·雪球三分法 | 债基·市场 | 股基·市场）
 * 右侧 slot 由调用方传入（导出 / 刷新 / 总数 / 筛选按钮）
 *
 * 各 tab 通过 `<FundsHeader active="bond" right={...}>` 等传入。
 *
 * 注意：discovery-* tab 只有一个「市场刷新」按钮（5 阶段流水线已内置 fund_name_em 拉名单）；
 * 老 tab 的「三分法刷新」按钮保留（刷新 yaml 名单 60 只的业绩）。
 * 两种刷新互斥：任一进行中时另一入口禁用（11-17 方案 B）。
 */
'use client';

import { useSearchParams } from 'next/navigation';
import { useState } from 'react';

import { ArrowPathIcon, Cog6ToothIcon, FunnelIcon } from '@heroicons/react/24/outline';

import { discoveryBondApi, discoveryStockApi } from '@/lib/api';
import { FundsNavigation } from './FundsNavigation';
import { FullRefreshDialog } from './FullRefreshDialog';
import { RefreshStatusPopover } from './RefreshStatusPopover';
import { SchedulerDialog } from './SchedulerDialog';
import type { FullRefreshFilters, RefreshStatus } from '@/lib/types';

export type FundsTab = 'bond' | 'stock' | 'discovery-bond' | 'discovery-stock' | 'managers';

interface FundsHeaderProps {
  active: FundsTab;
  total: number;
  /** 总数单位：基金 tab 是「只」，经理 tab 是「人」 */
  totalUnit?: string;
  activeFilterCount: number;
  onOpenMobileFilter: () => void;
  /** 「债基」时由父级调 reset 回调；「股票」也同 */
  onRefreshed: () => void;
  /** 刷新接口选择：'stock' → /funds/api/funds/stock/*，
   *  'discovery-bond'/'discovery-stock' → /funds/api/funds/discovery-*，
   *  'managers' → /funds/api/funds/managers/refresh */
  exportKind: FundsTab;
  /** 全量 refresh 完成回调（仅 discovery-* tab 传）：同步预筛选值到左侧 */
  onFullRefreshComplete?: (preFilters: FullRefreshFilters) => void;
  /** 当前生效的预筛选值（用于初始化弹窗 default） */
  preFilters?: FullRefreshFilters;
  /** 标题覆盖（11-15-source-segmented：合并页不再按 tab 命名，如「债基」「股基」） */
  titleOverride?: string;
}

const TITLE: Record<FundsTab, string> = {
  'bond': '债基·雪球三分法',
  'stock': '股基·雪球三分法',
  'discovery-bond': '债基·市场',
  'discovery-stock': '股基·市场',
  'managers': '经理·股票基金',
};

/** tab 的 refresh 端点（bond / stock 刷 yaml 名单业绩；managers 刷经理档案）。
 *  discovery-* tab 已合并到「全量刷新」按钮（pipeline L0 自动跑 fund_name_em）。 */
const REFRESH_URL: Partial<Record<FundsTab, string>> = {
  'bond': '/funds/api/funds/refresh',
  'stock': '/funds/api/funds/stock/refresh',
  'managers': '/funds/api/funds/managers/refresh',
};

/**
 * tab 的「全量刷新」端点（跑市场全量流水线 L0..L5）。
 *
 * ⚠ 11-14 修复：key 原来只有 'discovery-bond' / 'discovery-stock'，而 11-15 合并页
 * 之后 /bond 与 /stock 页传的是 exportKind="bond" / "stock" → 查表 undefined →
 * 按钮整个不渲染（全量刷新入口失联，只能等每周定时任务）。
 * 现在 key 与 exportKind 对齐；后端端点仍在 /api/funds/discovery-* 前缀下
 * （那套 router 活着，只是前端不再从 discovery-* 路由进）。
 */
const FULL_REFRESH_API: Partial<Record<FundsTab, {
  startFullRefresh: (filters: FullRefreshFilters) => Promise<{ task_id: string; status: string }>;
  pollFullRefreshStatus: (taskId: string) => Promise<RefreshStatus>;
}>> = {
  'bond': {
    startFullRefresh: (filters: FullRefreshFilters) => discoveryBondApi.fullRefresh(filters),
    pollFullRefreshStatus: (taskId: string) => discoveryBondApi.getFullRefreshStatus(taskId),
  },
  'stock': {
    startFullRefresh: (filters: FullRefreshFilters) => discoveryStockApi.fullRefresh(filters),
    pollFullRefreshStatus: (taskId: string) => discoveryStockApi.getFullRefreshStatus(taskId),
  },
};

export function FundsHeader({
  active,
  total,
  totalUnit = '只',
  activeFilterCount,
  onOpenMobileFilter,
  onRefreshed,
  exportKind,
  onFullRefreshComplete,
  preFilters,
  titleOverride,
}: FundsHeaderProps) {
  const title = titleOverride ?? TITLE[active];
  const refreshUrl = REFRESH_URL[exportKind];
  const statusUrl = refreshUrl ? `${refreshUrl}/status` : undefined;
  const fullRefreshApi = FULL_REFRESH_API[exportKind];

  const [fullOpen, setFullOpen] = useState(false);
  // 两种刷新互斥：三分法刷新（名单业绩）与市场刷新（全量流水线）不允许同时跑
  const [quickBusy, setQuickBusy] = useState(false);
  const [fullBusy, setFullBusy] = useState(false);
  const searchParams = useSearchParams();
  const [schedulerOpen, setSchedulerOpen] = useState(searchParams.get('scheduler') === '1');

  return (
    <header className="border-b border-rule bg-paper-card sticky top-0 z-30">
      <div className="max-w-[1400px] mx-auto px-3 sm:px-4 py-3 flex items-center justify-between gap-3">
        <div className="min-w-0 flex-1">
          <a
            href="/"
            className="text-xs text-ink-muted hover:text-ink-strong transition-colors"
          >
            ← 返回首页
          </a>
          <h1 className="text-lg font-semibold text-ink-strong mt-0.5">{title}</h1>
          <div className="mt-1">
            <FundsNavigation active={active} />
          </div>
        </div>
        <div className="flex items-center gap-2 sm:gap-3">
          {refreshUrl && (
            <RefreshStatusPopover
              refreshUrl={refreshUrl}
              statusUrl={statusUrl}
              onRefreshed={onRefreshed}
              disabled={fullBusy}
              onBusyChange={setQuickBusy}
            />
          )}
          {fullRefreshApi && onFullRefreshComplete && (
            <>
              <button
                onClick={() => setFullOpen(true)}
                disabled={quickBusy}
                className="inline-flex items-center gap-1 px-3 py-1.5 text-sm rounded-lg bg-paper-deep text-ink-muted hover:bg-info-tint hover:text-info transition-colors disabled:opacity-50 disabled:cursor-not-allowed disabled:hover:bg-paper-deep disabled:hover:text-ink-muted"
                aria-label="市场刷新"
                title={quickBusy ? '三分法刷新进行中，暂不可用' : '市场全量流水线（名单 → 业绩 → 经理 → 净值 → 风险指标），约 10 分钟起，低频'}
              >
                <ArrowPathIcon className={`w-4 h-4 ${fullBusy ? 'animate-spin' : ''}`} />
                市场刷新
              </button>
              <FullRefreshDialog
                open={fullOpen}
                onClose={() => setFullOpen(false)}
                startFullRefresh={fullRefreshApi.startFullRefresh}
                pollFullRefreshStatus={fullRefreshApi.pollFullRefreshStatus}
                onComplete={(pf) => {
                  setFullOpen(false);
                  onFullRefreshComplete(pf);
                  onRefreshed();
                }}
                initial={preFilters}
                disabled={quickBusy}
                onBusyChange={setFullBusy}
              />
            </>
          )}
          <span className="hidden sm:inline text-sm text-ink-muted">
            共 <span className="tnum font-semibold text-ink-strong">{total}</span> {totalUnit}
          </span>
          <button
            onClick={onOpenMobileFilter}
            className="lg:hidden inline-flex items-center gap-1 px-2.5 py-1.5 text-sm rounded-lg bg-paper-deep text-ink-muted"
            aria-label="打开筛选"
          >
            <FunnelIcon className="w-4 h-4" />
            筛选{activeFilterCount > 0 && <span className="text-info">({activeFilterCount})</span>}
          </button>
          {/* F18：定时任务不再 icon-only —— 宽屏与「市场刷新」同款文字标签（header 其余控件都有文字） */}
          <button type="button" onClick={() => setSchedulerOpen(true)} aria-label="定时任务" title="定时任务（可立即执行采集 / 查看历史）" aria-haspopup="dialog" className="inline-flex h-10 shrink-0 items-center justify-center gap-1.5 px-2 rounded-lg text-sm text-ink-muted transition-colors hover:bg-paper-deep hover:text-info focus-visible:outline-2 focus-visible:outline-info">
            <Cog6ToothIcon aria-hidden="true" className="h-5 w-5" />
            <span className="hidden md:inline">定时任务</span>
          </button>
        </div>
      </div>
      {schedulerOpen && <SchedulerDialog onClose={() => setSchedulerOpen(false)} />}
    </header>
  );
}
