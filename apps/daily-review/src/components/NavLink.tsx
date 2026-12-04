"use client";

// 顶部导航链接：当前页高亮（bg-gray-100 + 加重字重），其余保持默认灰。
import Link from "next/link";
import { usePathname } from "next/navigation";

export function NavLink({ href, children }: { href: string; children: React.ReactNode }) {
  const pathname = usePathname();
  // "/" 精确匹配；其余按前缀（如 /projects）
  const active = href === "/" ? pathname === "/" : pathname.startsWith(href);
  return (
    <Link
      href={href}
      aria-current={active ? "page" : undefined}
      className={`px-3 py-1 rounded-md no-underline ${
        active ? "bg-gray-100 text-gray-900 font-medium" : "text-gray-700 hover:bg-gray-100"
      }`}
    >
      {children}
    </Link>
  );
}
