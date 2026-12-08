import type { Metadata } from 'next';

// F17：各路由有自己的文档标题（根 layout 提供基础名，这里自动拼「夏普周榜 · 基金筛选」）
export const metadata: Metadata = {
  title: '夏普周榜',
};

export default function SharpeBoardLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return children;
}
