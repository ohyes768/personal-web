/**
 * useCustomStocks — 池外自选股清单管理 Hook
 *
 * - list() 拉取清单 + 各数据文件就绪标记
 * - add(codes, alsoFavorite) 提交后把返回的 job 交给 useRefreshJobs.accept 轮询
 * - refresh(codes) 补采 / remove(code) 删除
 * - ingestJob 由外部（page.tsx）从 useRefreshJobs 注入，用于驱动清单自动刷新
 */
'use client';

import { useCallback, useEffect, useState } from 'react';
import { customStocksApi } from '@/lib/api';
import type { CustomStockItem, RefreshJob } from '@/lib/types';

export interface UseCustomStocksResult {
  items: CustomStockItem[];
  loading: boolean;
  error: string | null;
  reload: () => Promise<void>;
  /** 返回被拒清单与后台采集任务（job 交给 useRefreshJobs.accept 纳入轮询） */
  add: (codes: string[], alsoFavorite?: boolean) => Promise<{ rejects: { code: string; reason: string }[]; job: RefreshJob | null }>;
  refreshIngest: (codes?: string[]) => Promise<RefreshJob | null>;
  remove: (code: string, removeFavorite?: boolean) => Promise<void>;
  /** 最近一次动作给用户的行内提示（成功/失败都放这里，不弹 toast） */
  notice: string | null;
  clearNotice: () => void;
}

export function useCustomStocks(
  enabled: boolean,
  ingestJob?: RefreshJob | null,
): UseCustomStocksResult {
  const [items, setItems] = useState<CustomStockItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const reload = useCallback(async () => {
    setLoading(true);
    try {
      const response = await customStocksApi.list();
      setItems(response.items);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : '自选股清单加载失败');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!enabled) return;
    void reload();
  }, [enabled, reload]);

  // 采集任务终态时自动刷新清单（就绪标记会变化）
  useEffect(() => {
    if (!enabled || !ingestJob) return;
    const active = ingestJob.status === 'queued' || ingestJob.status === 'running';
    if (!active) void reload();
  }, [enabled, ingestJob, reload]);

  const add = useCallback(async (codes: string[], alsoFavorite = true) => {
    const response = await customStocksApi.add(codes, alsoFavorite);
    if (response.accepted_codes.length > 0) {
      setNotice(`已受理 ${response.accepted_codes.length} 只自选股，正在后台采集基础数据…`);
      void reload();
    }
    return {
      rejects: response.rejected.map(r => ({ code: r.code, reason: r.reason ?? '不支持的代码' })),
      job: response.job ?? null,
    };
  }, [reload]);

  const refreshIngest = useCallback(async (codes?: string[]) => {
    const response = await customStocksApi.refresh(codes);
    if (response.accepted_codes.length > 0) {
      setNotice(`已受理 ${response.accepted_codes.length} 只自选股的补采任务…`);
    } else {
      setNotice('没有需要补采的自选股');
    }
    void reload();
    return response.job ?? null;
  }, [reload]);

  const remove = useCallback(async (code: string, removeFavorite = true) => {
    await customStocksApi.remove(code, removeFavorite);
    setNotice(`已移除自选股 ${code}（历史 AI 评级与估值报告已保留）`);
    void reload();
  }, [reload]);

  return {
    items,
    loading,
    error,
    reload,
    add,
    refreshIngest,
    remove,
    notice,
    clearNotice: () => setNotice(null),
  };
}
