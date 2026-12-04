import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "个人 RSS 中转",
  description: "个人 RSS 中转，汇总各 agent 推送的内容",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="zh-CN">
      <body className="antialiased">
        {children}
      </body>
    </html>
  );
}
