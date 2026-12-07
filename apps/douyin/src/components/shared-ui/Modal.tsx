'use client';

/**
 * Modal — 共享弹框外壳
 *
 * 统一三个弹框（视频详情 / RSS 订阅 / 定时任务 / 确认）的无障碍外壳：
 * - role="dialog" + aria-modal + aria-label
 * - Esc 关闭（window 级；弹框栈保证嵌套时只有最上层响应 Esc）
 * - 初始焦点进入弹框、Tab 焦点圈闭、关闭后焦点归还触发者
 * - body 滚动锁（防背景滚动）
 *
 * 视觉外壳沿用 douyin 出版物体系（半透明墨色遮罩 + paper 面板 + 圆角 + 深阴影）。
 * 各弹框的头部/主体仍由自身渲染（通过 children），本组件只管"壳 + 行为"。
 */
import { useEffect, useRef, useState, type ReactNode } from 'react';

const FOCUSABLE =
  'a[href], button:not([disabled]), textarea, input, select, [tabindex]:not([tabindex="-1"])';

// 弹框栈：嵌套弹框（如详情里的删除确认）只让最上层响应 Esc
const modalStack: symbol[] = [];

export interface ModalProps {
  onClose: () => void;
  /** 弹框无障碍名称（aria-label） */
  label: string;
  /** 面板最大宽度类，如 'max-w-[920px]' */
  maxWidthClassName?: string;
  children: ReactNode;
}

export function Modal({
  onClose,
  label,
  maxWidthClassName = 'max-w-[920px]',
  children,
}: ModalProps) {
  const panelRef = useRef<HTMLDivElement>(null);
  const lastActive = useRef<HTMLElement | null>(null);
  const [stackId] = useState(() => Symbol('modal'));

  // 入栈/出栈
  useEffect(() => {
    modalStack.push(stackId);
    return () => {
      const i = modalStack.indexOf(stackId);
      if (i >= 0) modalStack.splice(i, 1);
    };
  }, [stackId]);

  // Esc 关闭（仅最上层）+ Tab 焦点圈闭（仅最上层）
  useEffect(() => {
    const isTop = () => modalStack[modalStack.length - 1] === stackId;

    const onKey = (e: KeyboardEvent) => {
      if (!isTop()) return;
      if (e.key === 'Escape') {
        onClose();
        return;
      }
      if (e.key !== 'Tab' || !panelRef.current) return;
      const nodes = Array.from(
        panelRef.current.querySelectorAll<HTMLElement>(FOCUSABLE),
      ).filter((n) => n.offsetParent !== null);
      if (nodes.length === 0) return;
      const first = nodes[0];
      const last = nodes[nodes.length - 1];
      const active = document.activeElement as HTMLElement | null;
      if (e.shiftKey && (active === first || active === panelRef.current)) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && active === last) {
        e.preventDefault();
        first.focus();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose, stackId]);

  // 初始焦点 + 滚动锁 + 关闭后焦点归还
  useEffect(() => {
    lastActive.current = document.activeElement as HTMLElement | null;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';

    const t = window.setTimeout(() => {
      const panel = panelRef.current;
      if (!panel) return;
      const target =
        panel.querySelector<HTMLElement>('[data-autofocus]') ??
        panel.querySelector<HTMLElement>(FOCUSABLE) ??
        panel;
      (target ?? panel).focus();
    }, 0);

    return () => {
      window.clearTimeout(t);
      document.body.style.overflow = prevOverflow;
      lastActive.current?.focus?.();
    };
  }, []);

  return (
    <div
      className="fixed inset-0 z-50 bg-ink/45 backdrop-blur-md p-4 sm:p-6 flex items-start sm:items-center justify-center"
      onClick={onClose}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-label={label}
        tabIndex={-1}
        className={`relative w-full ${maxWidthClassName} max-h-[calc(100vh-32px)] sm:max-h-[calc(100vh-48px)] bg-paper rounded-[14px] shadow-[0_24px_64px_rgba(43,42,40,0.18)] flex flex-col overflow-hidden outline-none`}
        onClick={(e) => e.stopPropagation()}
      >
        {children}
      </div>
    </div>
  );
}
