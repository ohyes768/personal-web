import type { Metadata } from "next";
import NavLinks from "@/components/NavLinks";
import "./globals.css";

export const metadata: Metadata = {
  title: "定时任务管理",
  description: "NAS 定时任务调度、执行记录与日志",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="zh-CN">
      <body>
        <header className="site-header">
          <a href="/" className="back-home">← 返回首页</a>
          <span className="site-title">定时任务管理</span>
          <nav>
            {/* basePath=/tasks 由 Next 自动拼接，NavLinks 内部同样写相对 / 的 href */}
            <NavLinks />
          </nav>
        </header>
        <main className="container">{children}</main>
      </body>
    </html>
  );
}
