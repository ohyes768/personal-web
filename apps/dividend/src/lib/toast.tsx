/**
 * 轻量全局 toast（替代 hook 层残留的原生 alert()）
 *
 * 背景：alert() 在 Safari/移动端会覆盖整页、阻塞 JS，且无法与主题融合。
 * 页面已有 SchedulerSettingsModal 内联 toast 的先例（bg-good-tint/border-good/text-good-deep 等状态色），
 * 这里把同一模式提为全局单例，任何 hook/组件都能 `showToast(msg, kind)`，
 * 由 page.tsx 挂载的 <ToastHost /> 统一渲染，3 秒自动消失。
 *
 * 只走 CustomEvent（window 级），不引入状态库；无 Host 时静默失败（console.warn），
 * 保持调用方无依赖。
 */
import { useEffect, useState } from 'react';

export type ToastKind = 'success' | 'error';

interface ToastPayload {
  id: number;
  kind: ToastKind;
  msg: string;
}

let seq = 0;

/** 发一条 toast；kind 默认 error。无 ToastHost 挂载时只 console.warn。 */
export function showToast(msg: string, kind: ToastKind = 'error'): void {
  if (typeof window === 'undefined') return;
  seq += 1;
  const payload: ToastPayload = { id: seq, kind, msg };
  window.dispatchEvent(new CustomEvent<ToastPayload>('dividend:toast', { detail: payload }));
}

interface ToastHostProps {
  /** 自动消失毫秒数，默认 3000 */
  autoDismissMs?: number;
  /** 渲染位置，默认右下角 */
  className?: string;
}

/** 挂在 page 根节点的 toast 宿主。最多同时显示最近一条（新 toast 覆盖旧的）。 */
export function ToastHost({ autoDismissMs = 3000, className = '' }: ToastHostProps) {
  const [toast, setToast] = useState<ToastPayload | null>(null);

  useEffect(() => {
    const handler = (e: Event) => {
      const detail = (e as CustomEvent<ToastPayload>).detail;
      if (detail) setToast(detail);
    };
    window.addEventListener('dividend:toast', handler);
    return () => window.removeEventListener('dividend:toast', handler);
  }, []);

  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), autoDismissMs);
    return () => clearTimeout(t);
  }, [toast, autoDismissMs]);

  if (!toast) return null;

  return (
    <div
      role="status"
      aria-live="polite"
      className={`fixed bottom-4 right-4 z-[100] max-w-[min(90vw,420px)] px-4 py-2 rounded border text-sm shadow-sm ${
        toast.kind === 'success'
          ? 'bg-good-tint border-good text-good-deep'
          : 'bg-bad-tint border-bad text-bad-deep'
      } ${className}`}
    >
      {toast.msg}
    </div>
  );
}
