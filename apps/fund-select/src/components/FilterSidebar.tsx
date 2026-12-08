/**
 * 筛选面板（桌面左侧 / 移动底部 sheet 复用同一表单）
 *
 * dimensions: 数值维度 + 可选的 market_types 多选维度
 */
'use client';

import { XMarkIcon } from '@heroicons/react/24/outline';

import { MARKET_TYPE_OPTIONS, type FundFilters } from '@/lib/types';
import type { FilterKey, NumericFilterKey } from '@/lib/useFilters';

interface FilterPanelProps {
  filters: FundFilters;
  onChange: (key: FilterKey, value: number | boolean | string[] | null) => void;
  onClearAll: () => void;
  activeCount: number;
  /** 老 tab（bond / stock）不传；market tab 传 true 显示基金类型多选 */
  showMarketTypes?: boolean;
  /** market tab 基金类型可选项；不传 = MARKET_TYPE_OPTIONS 全集（仅老 tab 用得到） */
  marketTypeOptions?: { value: string; label: string }[];
  /** 隐藏「排除 QDII」复选框（QDII 不在该 tab universe 时用，如债基·市场） */
  hideExcludeQdii?: boolean;
  /** 锁定的字段 key 列表（disabled 不可改；用于预筛选字段：年限/规模/经理） */
  lockedFields?: string[];
  dimensions?: Dimension[];
}

export interface Dimension {
  /** 基金 tab 收窄到 NumericFilterKey；经理 tab 复用时用它自己的键（同名 query 参数） */
  key: NumericFilterKey | string;
  label: string;
  /** 阈值方向操作符（≥ 下限 / ≤ 上限）：与 FilterChipBar 的 chip 文案一致，
   *  用户不用在「侧栏无操作符」和「chip 有操作符」之间脑内换算（评审 F2） */
  op: '≥' | '≤';
  unit: string;
  min: number;
  max: number;
  step: number;
}

// F15：label 与 FilterChipBar 的 LABELS 同一套文案（成立年限 / 近3年回撤 / 经理从业），
// 用户从「侧栏输入」到「chip 回显」不用在两套叫法之间换算。
const DIMENSIONS: Dimension[] = [
  { key: 'min_age', label: '成立年限', op: '≥', unit: '年', min: 0, max: 20, step: 0.5 },
  { key: 'min_size_yi', label: '规模', op: '≥', unit: '亿', min: 0, max: 350, step: 5 },
  { key: 'max_dd_3y', label: '近3年回撤', op: '≤', unit: '%', min: 0, max: 20, step: 0.5 },
  { key: 'min_mgr_exp', label: '经理从业', op: '≥', unit: '年', min: 0, max: 20, step: 0.5 },
];

/** 股票 / 市场股基 tab 维度：四维 + 夏普（近 3 年，范围参考宇宙分布 -0.1 ~ 1.6） */
export const STOCK_DIMENSIONS: Dimension[] = [
  ...DIMENSIONS,
  { key: 'min_sharpe', label: '夏普', op: '≥', unit: '', min: -1, max: 2, step: 0.1 },
];

/** 筛选卡片外壳：标题「筛选」+「清空」。基金 tab 与经理 tab 共用，
 *  避免两套页面各自写 shell 后视觉漂移。 */
export function FilterPanelShell({ children, onClearAll, activeCount }: {
  children: React.ReactNode;
  onClearAll: () => void;
  activeCount: number;
}) {
  return (
    <div className="bg-paper-card rounded-lg border border-rule">
      <div className="px-2.5 py-2 border-b border-rule flex items-center justify-between gap-1">
        <span className="text-xs font-semibold text-ink-strong">筛选</span>
        <button
          onClick={onClearAll}
          disabled={activeCount === 0}
          className="text-[11px] text-ink-muted hover:text-down disabled:opacity-40 disabled:cursor-not-allowed"
        >
          清空
        </button>
      </div>
      {children}
    </div>
  );
}

export function DimensionControl({ dim, value, onChange, disabled = false }: {
  dim: Dimension;
  value: number | null;
  onChange: (v: number | null) => void;
  disabled?: boolean;
}) {
  return (
    <div className="px-2.5 py-2 border-b border-rule last:border-b-0">
      <div className="flex items-center justify-between gap-1">
        {/* F2：标签带操作符（≥/≤），与 chip 同一口径，方向不再靠猜 */}
        <span className="text-xs font-medium text-ink-strong shrink-0">
          <span className="text-ink-muted">{dim.op}</span> {dim.label}
        </span>
        <div className="flex items-center gap-0.5 min-w-0">
          <input
            type="number"
            min={dim.min}
            max={dim.max}
            step={dim.step}
            value={value ?? ''}
            placeholder="不限"
            disabled={disabled}
            onChange={e => {
              const raw = e.target.value;
              onChange(raw === '' ? null : Number(raw));
            }}
            className={`w-12 px-1 py-1 text-right text-xs tnum border border-rule rounded bg-paper-card focus:outline-none focus:border-info ${
              disabled ? 'opacity-50 cursor-not-allowed bg-paper-tint' : ''
            }`}
            aria-label={`${dim.op} ${dim.label}阈值（${dim.unit}）`}
          />
          <span className="text-[11px] text-ink-soft">{dim.unit}</span>
          {value !== null && !disabled && (
            // F22：清除按钮命中区 ≥24px（原来 14×14，移动端 sheet 里更难点）
            <button
              onClick={() => onChange(null)}
              className="p-1 -m-1 text-ink-soft hover:text-down"
              aria-label={`清除${dim.label}筛选`}
            >
              <XMarkIcon className="w-3.5 h-3.5" />
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

function MarketTypeControl({
  value, onChange, options,
}: {
  value: string[] | null;
  onChange: (next: string[] | null) => void;
  options: { value: string; label: string }[];
}) {
  const selected = value ?? [];
  const toggle = (v: string) => {
    const next = selected.includes(v)
      ? selected.filter(x => x !== v)
      : [...selected, v];
    onChange(next.length > 0 ? next : null);
  };

  return (
    <div className="px-2.5 py-2 border-b border-rule">
      <div className="flex items-center justify-between mb-1.5">
        <span className="text-xs font-medium text-ink-strong">基金类型</span>
        {selected.length > 0 && (
          <button
            onClick={() => onChange(null)}
            className="text-[11px] text-ink-soft hover:text-down"
            aria-label="清空基金类型筛选"
          >
            清空
          </button>
        )}
      </div>
      <div className="grid grid-cols-2 gap-1">
        {options.map(opt => {
          const checked = selected.includes(opt.value);
          return (
            <label
              key={opt.value}
              className="flex items-center gap-1 text-[11px] text-ink-muted cursor-pointer"
            >
              <input
                type="checkbox"
                checked={checked}
                onChange={() => toggle(opt.value)}
                className="rounded border-rule text-info focus:ring-info"
                aria-label={`筛选 ${opt.label}`}
              />
              {opt.label}
            </label>
          );
        })}
      </div>
    </div>
  );
}

export function FilterPanel({
  filters, onChange, onClearAll, activeCount,
  showMarketTypes = false, marketTypeOptions = MARKET_TYPE_OPTIONS,
  hideExcludeQdii = false,
  lockedFields = [],
  dimensions = DIMENSIONS,
}: FilterPanelProps) {
  return (
    <FilterPanelShell onClearAll={onClearAll} activeCount={activeCount}>
      {dimensions.map(dim => (
        <DimensionControl
          key={dim.key}
          dim={dim}
          value={filters[dim.key as NumericFilterKey]}
          disabled={lockedFields.includes(dim.key)}
          onChange={v => onChange(dim.key as FilterKey, v)}
        />
      ))}
      {showMarketTypes && (
        <MarketTypeControl
          value={filters.market_types}
          onChange={next => onChange('market_types', next)}
          options={marketTypeOptions}
        />
      )}
      {!hideExcludeQdii && (
        <label className="px-2.5 py-2 flex items-center gap-1.5 cursor-pointer">
          <input
            type="checkbox"
            checked={filters.exclude_qdii}
            onChange={e => onChange('exclude_qdii', e.target.checked)}
            className="rounded border-rule text-info focus:ring-info"
            aria-label="排除 QDII"
          />
          <span className="text-xs font-medium text-ink-strong">排除 QDII</span>
        </label>
      )}
    </FilterPanelShell>
  );
}
