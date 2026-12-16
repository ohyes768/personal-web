'use client';
import { useRef, type KeyboardEvent } from 'react';

export type AppTab = 'map' | 'dashboard' | 'market' | 'auction' | 'prices' | 'review' | 'maintenance';

/** 顶层页签。收录审核与小区数据维护各自独立，与地图查看同级。 */
const tabs: { key: AppTab; label: string }[] = [
  { key: 'map', label: '地图查看' },
  { key: 'dashboard', label: '数据看板' },
  { key: 'market', label: '滨江二手房全览' },
  { key: 'auction', label: '法拍数据' },
  // 价格详情通常由小区卡片点入; 有打开的详情时显示页签，让"切回别处再回来"不用重新点卡片。
  { key: 'prices', label: '价格详情' },
  { key: 'review', label: '小区收录审核' },
  { key: 'maintenance', label: '小区数据维护' },
];

// F4: 前四个是"看数据"，后两个是"管数据"，中间插一条分组，
// 避免 7 个平级页签混装消费者与管理员入口。
const MAINTENANCE_KEYS: AppTab[] = ['review', 'maintenance'];

// F3: 统一为标准 tablist 语义 (role=tab + aria-selected + 方向键切换),
// 与 CommunityDetailTabs 的页签行为一致
// F2: showPriceTab=false 时隐藏「价格详情」——没有打开的小区详情时它是死胡同，
//     露出来只会让人点进一个空页。
export default function AppTabs({ active, onChange, showPriceTab = true }: {
  active: AppTab;
  onChange: (tab: AppTab) => void;
  showPriceTab?: boolean;
}) {
  const refs = useRef<Record<string, HTMLButtonElement | null>>({});
  const visible = showPriceTab ? tabs : tabs.filter(t => t.key !== 'prices');

  const onKeyDown = (e: KeyboardEvent) => {
    const idx = visible.findIndex(t => t.key === active);
    let next = -1;
    if (e.key === 'ArrowRight') next = (idx + 1) % visible.length;
    else if (e.key === 'ArrowLeft') next = (idx - 1 + visible.length) % visible.length;
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = visible.length - 1;
    if (next < 0) return;
    e.preventDefault();
    onChange(visible[next].key);
    refs.current[visible[next].key]?.focus();
  };

  // R9: 数字键 1–7 快捷键此前完全不可发现（页面没有任何 UI 提示），
  // 在页签上标注快捷键号 + tablist 级 aria-label 双通道提示（触屏/读屏都够得着）。
  // 编号按完整页签序（与页面键盘处理器的 TAB_ORDER 一致），不能用可见序——
  // 「价格详情」隐藏时 review/maintenance 仍是 6/7，按可见序会标错
  const numOf = (key: AppTab) => tabs.findIndex(t => t.key === key) + 1;
  return (
    <div className="tab-nav" role="tablist" aria-label="页面导航（数字键 1-7 快速切换）" onKeyDown={onKeyDown}>
      {visible.map(tab => <span key={tab.key} style={{ display: 'contents' }}>
        {MAINTENANCE_KEYS.includes(tab.key) && tab.key === 'review' && (
          <span className="tab-group-sep" aria-hidden="true" title="维护" />
        )}
        <button
          ref={el => { refs.current[tab.key] = el; }}
          className={`tab-btn ${active === tab.key ? 'active' : ''}`}
          role="tab"
          aria-selected={active === tab.key}
          title={`快捷键 ${numOf(tab.key)}`}
          tabIndex={active === tab.key ? 0 : -1}
          onClick={() => onChange(tab.key)}
        >{tab.label}</button>
      </span>)}
    </div>
  );
}
