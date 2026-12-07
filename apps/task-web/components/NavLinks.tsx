"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";

// 顶部 nav 三个子页的 active 态（上一轮 critique P1：用户无法确认当前子页）。
// usePathname 返回不含 basePath 的路径：任务=/，其余 /schedule、/runs。
const ITEMS = [
  { href: "/", label: "任务", match: (p: string) => !p.startsWith("/schedule") && !p.startsWith("/runs") && !p.startsWith("/worker52") },
  { href: "/schedule", label: "排期日历", match: (p: string) => p.startsWith("/schedule") },
  { href: "/runs", label: "运行记录", match: (p: string) => p.startsWith("/runs") },
  { href: "/worker52", label: "52 队列", match: (p: string) => p.startsWith("/worker52") },
];

export default function NavLinks() {
  const pathname = usePathname() ?? "";
  return (
    <>
      {ITEMS.map((it) => {
        const active = it.match(pathname);
        return (
          <Link key={it.href} href={it.href} aria-current={active ? "page" : undefined}
            className={active ? "nav-active" : undefined}>
            {it.label}
          </Link>
        );
      })}
    </>
  );
}
