'use client';

/**
 * /funds 根路径 → /funds/bond（债基/股票 URL 对称化后的兼容重定向，保留 query）
 * 静态导出版：客户端跳转（服务端 searchParams 与 output:export 不兼容）
 */
import { Suspense, useEffect } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';

function RedirectClient() {
  const router = useRouter();
  const sp = useSearchParams();
  useEffect(() => {
    const qs = sp.toString();
    router.replace(`/bond${qs ? `?${qs}` : ''}`);
  }, [router, sp]);
  return null;
}

export default function RootPage() {
  return (
    <Suspense fallback={null}>
      <RedirectClient />
    </Suspense>
  );
}
