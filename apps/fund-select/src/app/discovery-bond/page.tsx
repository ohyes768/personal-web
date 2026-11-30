'use client';

/**
 * 债基·市场 tab 旧路由（/funds/discovery-bond）→ 合并页 redirect（静态导出版）
 * 11-15-source-segmented：?source=market 落到新页的市场态。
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
    router.replace(`/bond?${params.toString()}`);
  }, [router, sp]);
  return null;
}

export default function DiscoveryBondRedirectPage() {
  return (
    <Suspense fallback={null}>
      <RedirectClient />
    </Suspense>
  );
}
