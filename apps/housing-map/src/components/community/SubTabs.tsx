'use client';

import { type KeyboardEvent } from 'react';

// F3: 子页签与顶层页签/详情页签统一为标准 tablist 语义 + 方向键切换
export default function SubTabs({ tabs, active, onChange, label }: {
  tabs: [string, string, number | undefined][];
  active: string; onChange: (mode: string) => void; label: string;
}) {
  const onKeyDown = (e: KeyboardEvent) => {
    const idx = tabs.findIndex(t => t[0] === active);
    let next = -1;
    if (e.key === 'ArrowRight') next = (idx + 1) % tabs.length;
    else if (e.key === 'ArrowLeft') next = (idx - 1 + tabs.length) % tabs.length;
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = tabs.length - 1;
    if (next < 0) return;
    e.preventDefault();
    onChange(tabs[next][0]);
    (e.currentTarget.children[next] as HTMLButtonElement | undefined)?.focus();
  };
  return <div className="review-tabs directory-subtabs" role="tablist" aria-label={label} onKeyDown={onKeyDown}>
    {tabs.map(([key, text, count]) => (
      <button key={key} role="tab" aria-selected={active === key} tabIndex={active === key ? 0 : -1}
        onClick={() => onChange(key)}>
        {/* F9: 计数缺失时只出名称，不留看起来像加载中的「（…）」 */}
        {count == null ? text : `${text}（${count}）`}
      </button>
    ))}
  </div>;
}
