"use client";

import { useEffect, useState } from "react";

/** 值防抖：连续变化时延迟 delayMs 才放行，搜索框避免逐键打请求。 */
export function useDebouncedValue<T>(value: T, delayMs = 300): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setDebounced(value), delayMs);
    return () => clearTimeout(timer);
  }, [value, delayMs]);
  return debounced;
}
