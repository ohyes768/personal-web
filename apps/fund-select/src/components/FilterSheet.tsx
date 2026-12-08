/**
 * 移动端底部 sheet 筛选（≤640px），内嵌 FilterPanel
 */
'use client';

import { XMarkIcon } from '@heroicons/react/24/outline';
import { useEffect } from 'react';

import type { FundFilters } from '@/lib/types';
import type { FilterKey } from '@/lib/useFilters';
import { FilterPanel, type Dimension } from './FilterSidebar';

interface FilterSheetProps {
  isOpen: boolean;
  onClose: () => void;
  filters: FundFilters;
  onChange: (key: FilterKey, value: number | boolean | string[] | null) => void;
  onClearAll: () => void;
  activeCount: number;
  dimensions?: Dimension[];
  /** market tab 传 true 显示基金类型多选 */
  showMarketTypes?: boolean;
  /** market tab 基金类型可选项；不传 = MARKET_TYPE_OPTIONS 全集 */
  marketTypeOptions?: { value: string; label: string }[];
  /** 隐藏「排除 QDII」（QDII 不在该 tab universe 时用） */
  hideExcludeQdii?: boolean;
  /** 锁定的字段 key 列表（disabled） */
  lockedFields?: string[];
}

export function FilterSheet({
  isOpen, onClose, filters, onChange, onClearAll, activeCount,
  dimensions, showMarketTypes, marketTypeOptions, hideExcludeQdii, lockedFields,
}: FilterSheetProps) {
  // F14：与桌面抽屉同一套退出方式（Escape + body 锁），移动端底部 sheet 不再只能点 × / 遮罩
  useEffect(() => {
    if (!isOpen) return;
    document.body.style.overflow = 'hidden';
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.body.style.overflow = '';
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  return (
    <>
      <div className="fixed inset-0 bg-black/40 z-40 lg:hidden" onClick={onClose} aria-hidden="true" />
      <div
        className="fixed bottom-0 left-0 right-0 z-50 bg-paper rounded-t-2xl max-h-[80vh] overflow-y-auto lg:hidden"
        role="dialog"
        aria-modal="true"
        aria-label="筛选条件"
      >
        <div className="sticky top-0 bg-paper px-4 py-3 flex items-center justify-between border-b border-rule">
          <span className="font-semibold text-ink-strong">筛选</span>
          <button onClick={onClose} className="p-1 text-ink-muted hover:text-ink-strong" aria-label="关闭筛选">
            <XMarkIcon className="w-5 h-5" />
          </button>
        </div>
        <div className="p-3">
          <FilterPanel
            filters={filters}
            onChange={onChange}
            onClearAll={onClearAll}
            activeCount={activeCount}
            dimensions={dimensions}
            showMarketTypes={showMarketTypes}
            marketTypeOptions={marketTypeOptions}
            hideExcludeQdii={hideExcludeQdii}
            lockedFields={lockedFields}
          />
          <button
            onClick={onClose}
            className="w-full mt-3 py-2.5 text-sm font-medium text-white bg-accent hover:bg-accent-hover rounded-lg"
          >
            查看结果
          </button>
        </div>
      </div>
    </>
  );
}
