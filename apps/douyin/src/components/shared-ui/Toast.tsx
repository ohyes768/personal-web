'use client';

/**
 * Toast — 轻量操作反馈
 *
 * 替代"删除/复制后无任何回执"：底部居中的短提示，支持成功/错误两种语义，
 * 可带一个操作（如"撤销"）。视觉沿用 douyin 出版物体系（墨色卡片 + 语义色点）。
 *
 * 用法：页面持有 <ToastState>，由 useToast() 驱动；见 hooks.ts。
 */
import type { ReactNode } from 'react';

export interface ToastData {
  kind: 'success' | 'error';
  message: string;
  actionLabel?: string;
  onAction?: () => void;
}

export function Toast({ toast }: { toast: ToastData | null }) {
  if (!toast) return null;
  const isError = toast.kind === 'error';

  return (
    <div className="fixed left-1/2 bottom-8 z-[60] -translate-x-1/2 px-4 w-full max-w-[440px] pointer-events-none">
      <div
        role="status"
        aria-live="polite"
        className="pointer-events-auto flex items-center gap-3 bg-ink-strong text-paper rounded-lg shadow-[0_12px_32px_rgba(31,30,27,0.28)] px-4 py-3 font-ui text-[14px]"
      >
        <span
          aria-hidden
          className={`shrink-0 w-2 h-2 rounded-full ${
            isError ? 'bg-[#E38B8B]' : 'bg-[#9DC08D]'
          }`}
        />
        <span className="flex-1 leading-snug">{toast.message}</span>
        {toast.actionLabel && toast.onAction && (
          <button
            onClick={() => {
              toast.onAction?.();
            }}
            className="shrink-0 font-ui text-[13px] font-medium text-paper underline underline-offset-2 hover:opacity-80 cursor-pointer"
          >
            {toast.actionLabel}
          </button>
        )}
      </div>
    </div>
  );
}

export type { ToastData as ToastPayload };
export type ToastNode = ReactNode;
