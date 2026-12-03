"use client";

import { useEffect, useRef, type RefObject } from "react";

interface Options {
  /** 传了才响应 `/` 聚焦搜索框；无搜索框的页面省略。 */
  searchRef?: RefObject<HTMLInputElement | null>;
  /** Esc 时回调：清空搜索并复位该页筛选。 */
  onEscape: () => void;
  /** 弹窗打开等场景传 false 让位，避免与弹窗自带的 Esc 关闭叠加。 */
  enabled?: boolean;
}

/**
 * 页面级键盘加速器，对新手完全隐形（不改任何视觉布局）：
 *  - `/`（焦点不在输入控件时）聚焦本页搜索框
 *  - `Esc`（焦点在搜索框内：清空并失焦；焦点在别处且无弹窗：清空搜索并复位筛选）
 * 弹窗自带的 Esc 关闭由各弹窗 window 级监听负责，这里用 `enabled` 让位。
 */
export function usePageShortcuts({
  searchRef,
  onEscape,
  enabled = true,
}: Options) {
  const onEscapeRef = useRef(onEscape);
  onEscapeRef.current = onEscape;
  const searchRefRef = useRef(searchRef);
  searchRefRef.current = searchRef;

  useEffect(() => {
    if (!enabled) return;
    function isTyping(target: EventTarget | null): boolean {
      if (!(target instanceof HTMLElement)) return false;
      const tag = target.tagName;
      return (
        tag === "INPUT" ||
        tag === "TEXTAREA" ||
        tag === "SELECT" ||
        target.isContentEditable
      );
    }
    function onKey(event: KeyboardEvent) {
      const inSearch =
        !!searchRefRef.current?.current &&
        event.target === searchRefRef.current.current;
      if (event.key === "/" && !isTyping(event.target)) {
        if (searchRefRef.current?.current) {
          event.preventDefault();
          searchRefRef.current.current.focus();
        }
        return;
      }
      if (event.key === "Escape") {
        if (inSearch || !isTyping(event.target)) {
          onEscapeRef.current();
          if (inSearch) searchRefRef.current?.current?.blur();
        }
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [enabled]);
}
