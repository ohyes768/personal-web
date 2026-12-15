'use client';

export type AppTab = 'map' | 'dashboard' | 'market' | 'auction' | 'prices' | 'review' | 'maintenance';

/** 顶层页签。收录审核与小区数据维护各自独立，与地图查看同级。 */
const tabs: { key: AppTab; label: string }[] = [
  { key: 'map', label: '地图查看' },
  { key: 'dashboard', label: '数据看板' },
  { key: 'market', label: '滨江二手房全览' },
  { key: 'auction', label: '法拍数据' },
  // 价格详情通常由小区卡片点入; 常驻页签让"从详情切回别处再回来"不用重新点卡片。
  { key: 'prices', label: '价格详情' },
  { key: 'review', label: '小区收录审核' },
  { key: 'maintenance', label: '小区数据维护' },
];

export default function AppTabs({ active, onChange }: { active: AppTab; onChange: (tab: AppTab) => void }) {
  return <div className="tab-nav">
    {tabs.map(tab => <button key={tab.key} className={`tab-btn ${active === tab.key ? 'active' : ''}`}
      aria-pressed={active === tab.key}
      onClick={() => onChange(tab.key)}>{tab.label}</button>)}
  </div>;
}
