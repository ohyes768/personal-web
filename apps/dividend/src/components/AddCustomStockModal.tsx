/**
 * AddCustomStockModal — 「+ 添加自选股」弹框
 *
 * 两种添加方式：
 * - 单股搜索：实时联想全主板（useMarketSearch），点选累加待添加列表
 * - 批量粘贴：粘贴一串代码，前端解析分组（可添加 / 已在自选 / 非主板 / 无效）
 * 底部默认勾选「同时加入收藏跟踪」，提交交给 onAdd（弹框只负责收集，不直接调接口）。
 */
'use client';

import { useMemo, useState } from 'react';
import { Modal } from '@/components/shared-ui/Modal';
import { useMarketSearch } from '@/lib/hooks/useMarketSearch';
import { parsePastedCodes } from '@/lib/custom-stocks';
import type { MarketSearchItem } from '@/lib/types';

type Mode = 'search' | 'paste';

export interface AddCustomStockModalProps {
  isOpen: boolean;
  onClose: () => void;
  /** 提交：返回被拒清单（code + 原因），弹框展示后由父组件关闭 */
  onAdd: (codes: string[], alsoFavorite: boolean) => Promise<{ code: string; reason: string }[]>;
  /** 当前自选股代码集合（用于「已在自选」标记与粘贴解析） */
  existingCodes: Set<string>;
}

export function AddCustomStockModal({ isOpen, onClose, onAdd, existingCodes }: AddCustomStockModalProps) {
  const [mode, setMode] = useState<Mode>('search');
  const [keyword, setKeyword] = useState('');
  const [pasteText, setPasteText] = useState('');
  const [alsoFavorite, setAlsoFavorite] = useState(true);
  const [pending, setPending] = useState<MarketSearchItem[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const [rejects, setRejects] = useState<{ code: string; reason: string }[]>([]);
  const [submitError, setSubmitError] = useState<string | null>(null);

  const { results, loading, error } = useMarketSearch(isOpen && mode === 'search', keyword);

  const parsed = useMemo(
    () => (mode === 'paste' ? parsePastedCodes(pasteText, existingCodes) : null),
    [mode, pasteText, existingCodes],
  );

  const pendingCodes = useMemo(() => {
    if (mode === 'search') return pending.map(p => p.code);
    return parsed?.valid ?? [];
  }, [mode, pending, parsed]);

  const reset = () => {
    setKeyword('');
    setPasteText('');
    setPending([]);
    setRejects([]);
    setSubmitError(null);
    setSubmitting(false);
  };

  const handleClose = () => {
    reset();
    onClose();
  };

  const togglePending = (item: MarketSearchItem) => {
    setPending(prev => {
      const exists = prev.some(p => p.code === item.code);
      if (exists) return prev.filter(p => p.code !== item.code);
      return [...prev, item];
    });
  };

  const handleSubmit = async () => {
    const codes = pendingCodes;
    if (codes.length === 0 || submitting) return;
    setSubmitting(true);
    setSubmitError(null);
    try {
      const rejected = await onAdd(codes, alsoFavorite);
      setRejects(rejected);
      if (rejected.length === 0) {
        handleClose();
        return;
      }
      // 有被拒项：留在弹框展示原因；成功的部分已提交
      setPending([]);
      setPasteText('');
    } catch (err) {
      // 提交失败（网络等）：留在弹框行内提示，不清空已选内容
      setSubmitError(err instanceof Error ? err.message : '提交失败，请稍后重试');
    } finally {
      setSubmitting(false);
    }
  };

  const submitLabel = mode === 'search'
    ? `开始添加并采集（${pending.length} 只）`
    : `开始添加并采集（${parsed?.valid.length ?? 0} 只）`;

  return (
    <Modal
      isOpen={isOpen}
      onClose={handleClose}
      title="添加池外自选股"
      size="md"
      footer={
        <div className="flex items-center justify-between gap-3">
          <label className="flex items-center gap-2 text-sm text-ink-muted cursor-pointer">
            <input
              type="checkbox"
              checked={alsoFavorite}
              onChange={e => setAlsoFavorite(e.target.checked)}
              className="accent-[var(--color-accent,#2563eb)]"
            />
            同时加入收藏跟踪
          </label>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={handleClose}
              className="px-3 py-2 text-sm text-ink-muted hover:text-ink-strong rounded border border-transparent hover:border-rule"
            >
              取消
            </button>
            <button
              type="button"
              onClick={() => void handleSubmit()}
              disabled={pendingCodes.length === 0 || submitting}
              className="px-4 py-2 text-sm font-medium rounded bg-accent text-white disabled:opacity-40 disabled:cursor-not-allowed"
            >
              {submitting ? '提交中…' : submitLabel}
            </button>
          </div>
        </div>
      }
    >
      {/* 模式切换 */}
      <div className="flex gap-2 mb-4">
        {(['search', 'paste'] as Mode[]).map(m => (
          <button
            key={m}
            type="button"
            onClick={() => { setMode(m); setRejects([]); setSubmitError(null); }}
            className={`px-3 py-1.5 text-sm rounded-md border transition-colors ${
              mode === m
                ? 'bg-paper-tint text-ink-strong border-rule-strong font-medium'
                : 'text-ink-muted border-transparent hover:border-rule'
            }`}
          >
            {m === 'search' ? '单股搜索' : '批量粘贴'}
          </button>
        ))}
      </div>

      {submitError && (
        <div role="alert" className="mb-3 rounded-md border border-red-400/40 bg-bad-tint px-3 py-2 text-xs text-bad">
          提交失败：{submitError}
        </div>
      )}

      {rejects.length > 0 && (
        <div role="alert" className="mb-3 rounded-md border border-red-400/40 bg-bad-tint px-3 py-2 text-xs text-bad">
          <p className="font-medium">以下代码未能添加：</p>
          <ul className="mt-1 list-disc list-inside">
            {rejects.map(r => (
              <li key={r.code}>
                <span className="font-mono">{r.code}</span> — {r.reason}
              </li>
            ))}
          </ul>
        </div>
      )}

      {mode === 'search' ? (
        <div className="space-y-3">
          <input
            type="text"
            value={keyword}
            onChange={e => setKeyword(e.target.value)}
            placeholder="输入代码前缀或名称关键词（如 6005 / 茅台）"
            autoFocus
            className="w-full bg-paper text-ink border border-rule-strong rounded-md px-3 py-2 text-sm focus:outline-none focus:border-accent focus:ring-2 focus:ring-accent/20"
          />
          {pending.length > 0 && (
            <div className="flex flex-wrap gap-1.5">
              {pending.map(p => (
                <button
                  key={p.code}
                  type="button"
                  onClick={() => togglePending(p)}
                  className="inline-flex items-center gap-1 px-2 py-1 rounded-md bg-accent/10 text-accent border border-accent/30 text-xs"
                >
                  <span className="font-mono">{p.code}</span>
                  {p.name && <span>{p.name}</span>}
                  <span aria-hidden>✕</span>
                </button>
              ))}
            </div>
          )}
          <div className="max-h-64 overflow-y-auto rounded-md border border-rule divide-y divide-rule/40">
            {error && <p className="px-3 py-3 text-xs text-bad">检索失败：{error}</p>}
            {loading && keyword && <p className="px-3 py-3 text-xs text-ink-muted">正在检索全主板…</p>}
            {!loading && keyword && results.length === 0 && !error && (
              <p className="px-3 py-3 text-xs text-ink-muted">没有匹配的股票</p>
            )}
            {results.map(item => {
              const isPending = pending.some(p => p.code === item.code);
              return (
                <div key={item.code} className="flex items-center gap-2 px-3 py-2 text-sm">
                  <span className="font-mono text-xs text-ink-muted w-14 shrink-0">{item.code}</span>
                  <span className={`flex-1 truncate min-w-0 ${item.supported ? 'text-ink' : 'text-ink-muted'}`}>
                    {item.name || '—'}
                    {item.exchange && <span className="ml-1 text-xs text-ink-soft">{item.exchange}</span>}
                    {item.industry && <span className="ml-1 text-xs text-ink-soft">{item.industry}</span>}
                  </span>
                  {item.pe != null && <span className="text-xs text-ink-soft tabular-nums shrink-0">PE {item.pe}</span>}
                  {item.is_custom && <span className="text-xs text-ink-soft shrink-0">已在自选</span>}
                  {!item.is_custom && item.in_pool && <span className="text-xs text-ink-soft shrink-0">已在池内</span>}
                  {!item.supported && (
                    <span className="text-xs text-ink-soft shrink-0" title={item.unsupported_reason ?? ''}>
                      暂不支持
                    </span>
                  )}
                  <button
                    type="button"
                    onClick={() => togglePending(item)}
                    disabled={!item.supported || item.is_custom || item.in_pool}
                    className={`shrink-0 px-2 py-1 text-xs rounded border transition-colors ${
                      isPending
                        ? 'bg-accent/10 text-accent border-accent/30'
                        : 'text-ink-muted border-rule hover:border-accent hover:text-accent disabled:opacity-30 disabled:cursor-not-allowed'
                    }`}
                  >
                    {isPending ? '已选' : '+ 选择'}
                  </button>
                </div>
              );
            })}
          </div>
          <p className="text-[11px] text-ink-soft">
            仅支持沪深主板 A 股（600/601/603/605、000/001/002/003）；添加后自动补齐股息率、M120、财务与板块数据，不自动触发 AI 评级/估值。
          </p>
        </div>
      ) : (
        <div className="space-y-3">
          <textarea
            value={pasteText}
            onChange={e => setPasteText(e.target.value)}
            placeholder={'粘贴一批 6 位代码，支持逗号 / 空格 / 换行分隔：\n600519 000858\n601318'}
            rows={5}
            className="w-full bg-paper text-ink border border-rule-strong rounded-md px-3 py-2 text-sm font-mono focus:outline-none focus:border-accent focus:ring-2 focus:ring-accent/20"
          />
          {parsed && (parsed.valid.length + parsed.nonMainBoard.length + parsed.invalid.length + parsed.existing.length) > 0 && (
            <div className="space-y-1.5 text-xs">
              {parsed.valid.length > 0 && (
                <p className="text-good">可添加 {parsed.valid.length} 只：{parsed.valid.join('、')}</p>
              )}
              {parsed.existing.length > 0 && (
                <p className="text-ink-muted">已在自选名单 {parsed.existing.length} 只（跳过）：{parsed.existing.join('、')}</p>
              )}
              {parsed.nonMainBoard.length > 0 && (
                <p className="text-warn-deep">
                  非主板 {parsed.nonMainBoard.length} 只：
                  {parsed.nonMainBoard.map(n => `${n.code}（${n.reason}）`).join('、')}
                </p>
              )}
              {parsed.invalid.length > 0 && (
                <p className="text-bad">无法解析 {parsed.invalid.length} 项：{parsed.invalid.join('、')}</p>
              )}
              {parsed.duplicates.length > 0 && (
                <p className="text-ink-soft">重复输入 {parsed.duplicates.length} 项（已合并）</p>
              )}
            </div>
          )}
        </div>
      )}
    </Modal>
  );
}
