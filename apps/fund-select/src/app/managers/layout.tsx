import type { Metadata } from 'next';

// F17：各路由有自己的文档标题（根 layout 提供基础名，这里自动拼「经理档案 · 基金筛选」）
export const metadata: Metadata = {
  title: '经理档案',
};

export default function ManagersLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return children;
}
