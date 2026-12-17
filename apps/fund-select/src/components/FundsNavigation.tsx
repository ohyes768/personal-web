/**
 * 五 Tab 公共导航（债基 | 股基 | 经理 | 夏普榜单 | 夏普走势）
 *
 * 11-15-source-segmented：原「债基/股基 × 雪球三分法/市场」4 个采集 tab 收敛为
 * 2 个 tab + 页内来源分段控件（SourceSegmented）；/discovery-bond、/discovery-stock
 * 两个旧路由 301 到新参数页（收藏兼容），不再出现在导航。
 *
 * 从 FundsHeader 提取，供筛选页（经 FundsHeader）与三个只读页（经理 / 夏普榜单 / 夏普走势）复用。
 * 注意：导航只负责页面切换；「刷新来源」（FundsTab / exportKind）仍只有
 * 两个采集 tab——经理页与夏普榜单页是只读页面，刷新入口只在经理页单独提供；
 * 夏普走势页是纯现算只读，不写库不进调度。
 *
 * href 是相对 basePath 的路径（basePath=/funds，Link 自动补前缀）。
 */
'use client';

import Link from 'next/link';

export type FundsNavTab =
  | 'bond'
  | 'stock'
  | 'discovery-bond'
  | 'discovery-stock'
  | 'managers'
  | 'sharpe-board'
  | 'sharpe-trend'
  | 'replacement';

const TABS: { key: FundsNavTab; href: string; label: string }[] = [
  { key: 'bond', href: '/bond', label: '债基' },
  { key: 'stock', href: '/stock', label: '股基' },
  { key: 'managers', href: '/managers', label: '经理' },
  { key: 'sharpe-board', href: '/sharpe-board', label: '夏普榜单' },
  { key: 'sharpe-trend', href: '/sharpe-trend', label: '夏普走势' },
  { key: 'replacement', href: '/replacement', label: '换基周检' },
];

export function FundsNavigation({ active }: { active: FundsNavTab }) {
  return (
    <nav className="flex items-center gap-0.5 text-sm flex-wrap" aria-label="基金页面导航">
      {TABS.map(tab => (
        <Link
          key={tab.key}
          href={tab.href}
          aria-current={active === tab.key ? 'page' : undefined}
          className={`px-2 py-0.5 rounded transition-colors ${
            active === tab.key
              ? 'bg-accent text-white'
              : 'text-ink-muted hover:text-ink-strong'
          }`}
        >
          {tab.label}
        </Link>
      ))}
    </nav>
  );
}
