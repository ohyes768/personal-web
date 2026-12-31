/**
 * useMarketSearch — 全主板检索联想 Hook（供池外自选股添加入口）
 *
 * - 300ms 防抖 + 请求序号防竞态（与 useStockSearch 同一范式）
 * - 关键词为空或 disabled 时不发请求
 */
'use client';

import { useEffect, useRef, useState } from 'react';
import { customStocksApi } from '@/lib/api';
import type { MarketSearchItem } from '@/lib/types';

const SEARCH_DEBOUNCE_MS = 300;

export interface UseMarketSearchResult {
  /** 命中候选（主板在前，非主板排后） */
  results: MarketSearchItem[];
  loading: boolean;
  error: string | null;
}

export function useMarketSearch(enabled: boolean, keyword: string, limit = 15): UseMarketSearchResult {
  const [results, setResults] = useState<MarketSearchItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const requestSeqRef = useRef(0);

  const query = keyword.trim();

  useEffect(() => {
    if (!enabled || !query) {
      requestSeqRef.current += 1; // 作废在途请求
      setResults([]);
      setLoading(false);
      setError(null);
      return;
    }

    const seq = ++requestSeqRef.current;
    setLoading(true);
    setError(null);

    const timer = setTimeout(async () => {
      try {
        const response = await customStocksApi.marketSearch(query, limit);
        if (seq !== requestSeqRef.current) return; // 旧响应，丢弃
        setResults(response.items);
      } catch (err) {
        if (seq !== requestSeqRef.current) return;
        setResults([]);
        setError(err instanceof Error ? err.message : '全主板检索失败');
      } finally {
        if (seq === requestSeqRef.current) setLoading(false);
      }
    }, SEARCH_DEBOUNCE_MS);

    return () => clearTimeout(timer);
  }, [enabled, query, limit]);

  return { results, loading, error };
}
