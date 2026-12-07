'use client';

import { useEffect, useRef, type RefObject } from 'react';

const FOCUSABLE_SELECTOR =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

// 当前活动的弹窗栈：嵌套弹窗只有最上层一层响应 Esc / Tab 圈定，
// 避免一次按键穿透关掉两层（如确认框叠在表单弹窗上）。
const activeLevels: number[] = [];
let nextLevel = 0;

/** 测试用：清空对话框层级计数（各测试文件的 beforeEach 调用）。 */
export function resetDialogLevelForTests() {
  activeLevels.length = 0;
  nextLevel = 0;
}

/**
 * 统一模态行为（2026-12 评审 F3/F25）：Esc 关闭（onEscape=null 时禁用，
 * 如 busy 中或带未保存输入的表单）、Tab 焦点圈定在弹窗内、关闭后焦点
 * 归还触发器。每个模态挂一次；嵌套弹窗（确认框叠在表单弹窗上）只让
 * 最上层一层响应按键，焦点归还按"最后关闭的顶层弹窗"执行。
 *
 * deps 含 onEscape：回调多为内联箭头，父组件重渲染即重挂监听——
 * 成本可忽略，且保证监听永远持有最新回调（单测的 hooks mock 也依赖
 * deps 变化重跑 effect）。焦点捕获只发生一次（首次 effect），避免
 * 重挂时把"弹窗内当前焦点"误当成触发器。
 */
export function useDialogBehavior(
  containerRef: RefObject<HTMLElement | null>,
  onEscape: (() => void) | null,
  opts: { allowEscape?: boolean; enabled?: boolean; triggerRef?: RefObject<HTMLElement | null> } = {},
) {
  const { allowEscape = true, enabled = true, triggerRef } = opts;
  const escapeRef = useRef({ onEscape, allowEscape });
  escapeRef.current = { onEscape, allowEscape };
  // undefined=尚未捕获；null=打开时 body 持有焦点（无处可归还）
  const prevFocusRef = useRef<HTMLElement | null | undefined>(undefined);

  useEffect(() => {
    if (!enabled) return;
    if (typeof document === 'undefined') return;
    const myLevel = ++nextLevel;
    activeLevels.push(myLevel);
    const isTop = () => activeLevels[activeLevels.length - 1] === myLevel;
    if (prevFocusRef.current === undefined) {
      const raw = (typeof document.activeElement === 'object'
        ? document.activeElement
        : null) as HTMLElement | null;
      // 常驻挂载的弹窗（open 态切换）：点击触发动作的默认焦点处理可能落在 body，
      // 此时把触发器记为归还目标，保证"焦点从哪来回哪去"。
      const bodyFocused = typeof document.body !== 'undefined' && raw === document.body;
      prevFocusRef.current = bodyFocused && triggerRef?.current ? triggerRef.current : raw;
    }
    const previous = prevFocusRef.current;
    const container = containerRef.current;
    const focusables = container
      ? Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR))
      : [];
    if (container && focusables.length > 0 && !container.contains(document.activeElement)) {
      focusables[0].focus();
    }
    function onKeydown(event: KeyboardEvent) {
      if (!isTop()) return;
      if (event.key === 'Escape') {
        if (escapeRef.current.allowEscape && escapeRef.current.onEscape) {
          escapeRef.current.onEscape();
        }
        return;
      }
      if (event.key !== 'Tab' || focusables.length === 0) return;
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      const active = document.activeElement;
      if (event.shiftKey && (active === first || active === container)) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && active === last) {
        event.preventDefault();
        first.focus();
      }
    }
    document.addEventListener('keydown', onKeydown);
    return () => {
      // document 可能已被测试桩撤走（或 HMR 卸载），按存在性降级
      if (typeof document !== 'undefined') {
        document.removeEventListener('keydown', onKeydown);
      }
      const wasTop = isTop();
      const idx = activeLevels.indexOf(myLevel);
      if (idx >= 0) activeLevels.splice(idx, 1);
      if (
        wasTop &&
        previous &&
        typeof document !== 'undefined' &&
        typeof previous.focus === 'function' &&
        typeof document.contains === 'function' &&
        document.contains(previous)
      ) {
        previous.focus();
      }
    };
  }, [containerRef, onEscape, enabled, triggerRef]);
}
