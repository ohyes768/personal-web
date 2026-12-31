/**
 * CustomStocksDrawerSection — 「数据更新」抽屉内的「池外自选股」管理区
 *
 * 折叠行展示数量；展开展示清单（每只股各数据文件的就绪标记）、
 * 单股补采与删除（删除前二次确认，说明历史 AI 报告保留）。
 */
'use client';

import { useState } from 'react';
import type { CustomStockItem } from '@/lib/types';

const READY_LABELS: { key: keyof CustomStockItem['ready']; label: string }[] = [
  { key: 'dividend', label: '股息率' },
  { key: 'm120', label: 'M120' },
  { key: 'realtime', label: '现价' },
  { key: 'financial', label: '财务' },
  { key: 'board', label: '板块' },
];

function ReadyPips({ ready }: { ready: CustomStockItem['ready'] }) {
  return (
    <span className="inline-flex items-center gap-1.5 text-[11px]">
      {READY_LABELS.map(({ key, label }) => (
        <span key={key} className={ready[key] ? 'text-good' : 'text-ink-soft/60'} title={`${label}${ready[key] ? '已就绪' : '待补采'}`}>
          {label}{ready[key] ? '✓' : '·'}
        </span>
      ))}
    </span>
  );
}

export interface CustomStocksDrawerSectionProps {
  items: CustomStockItem[];
  loading: boolean;
  error: string | null;
  onRetryOne: (code: string) => void;
  onRemove: (code: string) => void;
  onOpenAdd: () => void;
}

export function CustomStocksDrawerSection({
  items, loading, error, onRetryOne, onRemove, onOpenAdd,
}: CustomStocksDrawerSectionProps) {
  const [open, setOpen] = useState(false);
  const [confirmingCode, setConfirmingCode] = useState<string | null>(null);

  return (
    <div className="rounded-lg border border-rule bg-paper-card divide-y divide-rule">
      <div className="flex items-center gap-3 px-3 py-2.5">
        <button
          type="button"
          onClick={() => setOpen(o => !o)}
          aria-expanded={open}
          className="flex-1 min-w-0 flex items-center gap-2 text-left"
        >
          <span className="text-[13px] font-medium text-ink">池外自选股</span>
          <span className="text-xs bg-paper-deep text-ink px-1.5 py-0.5 rounded tabular-nums">{items.length}</span>
          <span className="text-[11px] text-ink-muted">手动添加的主板个股</span>
          <svg
            className={`w-3 h-3 ml-auto transition-transform ${open ? 'rotate-180' : ''}`}
            fill="none" stroke="currentColor" viewBox="0 0 24 24"
          >
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
          </svg>
        </button>
        <button
          type="button"
          onClick={onOpenAdd}
          className="flex-shrink-0 px-2.5 py-1.5 text-xs rounded border border-rule-strong text-ink hover:border-accent hover:text-accent transition-colors"
        >
          + 添加
        </button>
      </div>

      {open && (
        <div className="px-3 py-2 text-xs">
          {error && <p className="text-bad pb-2">清单加载失败：{error}</p>}
          {loading && items.length === 0 && <p className="text-ink-muted pb-2">加载中…</p>}
          {!loading && items.length === 0 && !error && (
            <p className="text-ink-muted pb-1">
              还没有池外自选股。搜索框搜不到股票时可直接顺手添加，或点右上角「+ 添加」。
            </p>
          )}
          <ul className="divide-y divide-rule/40">
            {items.map(item => {
              const allReady = Object.values(item.ready).every(Boolean);
              return (
                <li key={item.code} className="py-2 space-y-1.5">
                  <div className="flex items-center gap-2">
                    <span className="font-mono text-ink-soft w-14 shrink-0">{item.code}</span>
                    <span className="flex-1 min-w-0 truncate text-ink">
                      {item.name || '—'}
                      {item.exchange && <span className="ml-1 text-ink-soft">{item.exchange}</span>}
                    </span>
                    {allReady ? (
                      <span className="text-good shrink-0">✓ 齐全</span>
                    ) : (
                      <button
                        type="button"
                        onClick={() => onRetryOne(item.code)}
                        className="shrink-0 text-info underline"
                      >
                        补采
                      </button>
                    )}
                    {confirmingCode === item.code ? (
                      <>
                        <button
                          type="button"
                          onClick={() => { onRemove(item.code); setConfirmingCode(null); }}
                          className="shrink-0 px-1.5 py-0.5 rounded bg-bad-tint text-bad border border-red-400/40"
                          title="同时从自选池及收藏跟踪移除，历史 AI 评级与估值报告保留"
                        >
                          确认删除
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfirmingCode(null)}
                          className="shrink-0 text-ink-muted hover:text-ink-strong"
                        >
                          取消
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        onClick={() => setConfirmingCode(item.code)}
                        className="shrink-0 text-ink-soft hover:text-bad"
                        aria-label={`删除自选股 ${item.code}`}
                      >
                        删除
                      </button>
                    )}
                  </div>
                  <div className="pl-16">
                    <ReadyPips ready={item.ready} />
                  </div>
                </li>
              );
            })}
          </ul>
          <p className="pt-2 text-[11px] text-ink-soft">
            删除纯池外自选股会同步移出收藏跟踪；历史 AI 评级与估值报告一律保留。
          </p>
        </div>
      )}
    </div>
  );
}
