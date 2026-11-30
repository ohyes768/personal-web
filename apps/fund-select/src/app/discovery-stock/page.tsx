'use client';

/**
 * 股基·市场 tab 旧路由（/funds/discovery-stock）→ 合并页 redirect（静态导出版）
 */
import { Suspense, useEffect } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';

function RedirectClient() {
  const router = useRouter();
  const sp = useSearchParams();
  useEffect(() => {
    const params = new URLSearchParams();
    sp.forEach((v, k) => { if (v !== '') params.set(k, v); });
    params.set('source', 'market');
    router.replace(`/stock?${params.toString()}`);
  }, [router, sp]);
  return null;
}

export default function DiscoveryStockRedirectPage() {
  return (
    <Suspense fallback={null}>
      <RedirectClient />
    </Suspense>
  );
}
