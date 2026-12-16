'use client';
import { useState, useCallback, type KeyboardEvent, type ReactNode } from 'react';

export type DetailTab = 'overview' | 'boundary';

export default function CommunityDetailTabs({ communityId, children, boundary, initialTab = 'overview', onTabChange }: {
  communityId: string; auctionCount?: number; children: ReactNode; boundary?: ReactNode;
  initialTab?: DetailTab;
  onTabChange?: (tab: DetailTab) => void;
}) {
  const [tab, setTabState] = useState<DetailTab>(initialTab === 'boundary' && boundary ? 'boundary' : 'overview');
  // F16: 外部切换小区后按 communityId 恢复上次 tab; 变更上抛供父级缓存
  const setTab = useCallback((next: DetailTab) => {
    setTabState(next);
    onTabChange?.(next);
  }, [onTabChange]);
  const panel = (name: string) => ({
    role: 'tabpanel' as const,
    id: `${name}-panel-${communityId}`,
    'aria-labelledby': `${name}-tab-${communityId}`,
  });
  // F3: 与其它页签一致, 支持左右方向键切换
  const onKeyDown = (e: KeyboardEvent) => {
    if (!boundary) return;
    if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
      e.preventDefault();
      const next = tab === 'overview' ? 'boundary' : 'overview';
      setTab(next);
      document.getElementById(`${next}-tab-${communityId}`)?.focus();
    }
  };
  return <>
    <div className="community-detail-tabs" role="tablist" aria-label="小区详情" onKeyDown={onKeyDown}>
      <button id={`overview-tab-${communityId}`} role="tab" aria-selected={tab === 'overview'} aria-controls={`overview-panel-${communityId}`} tabIndex={tab === 'overview' ? 0 : -1} onClick={() => setTab('overview')}>小区概况</button>
      {boundary && <button id={`boundary-tab-${communityId}`} role="tab" aria-selected={tab === 'boundary'} aria-controls={`boundary-panel-${communityId}`} tabIndex={tab === 'boundary' ? 0 : -1} onClick={() => setTab('boundary')}>地块轮廓</button>}
    </div>
    {tab === 'overview' && <div {...panel('overview')}>{children}</div>}
    {tab === 'boundary' && boundary && <div {...panel('boundary')}>{boundary}</div>}
  </>;
}
