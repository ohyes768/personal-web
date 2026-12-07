'use client';

/**
 * ConfirmDialog — 共享确认弹层
 *
 * 用于破坏性操作（删除记录 / 删除记录并原始文件）：
 * 给出"标题 + 后果说明 + 取消/确认"，替代原生 window.confirm
 * （视觉与自研弹框体系断裂），并给"删原文件"这种不可逆操作加一道确认。
 *
 * danger 模式为两段式确认：首次点击"武装"按钮（6 秒内不点第二次自动还原），
 * 第二次点击才真正执行——给误点一个反悔窗口（H5 错误预防）。
 *
 * 视觉沿用 douyin 出版物体系（paper 面板 + 墨色文字 + accent/danger 强调）。
 */
import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { Modal } from './Modal';

const ARM_TIMEOUT_MS = 6000;

export interface ConfirmDialogProps {
  open: boolean;
  onClose: () => void;
  onConfirm: () => void | Promise<void>;
  /** 主标题，如视频标题 */
  title: string;
  /** 后果说明（正文，可多行） */
  message: ReactNode;
  confirmLabel: string;
  /** 危险操作第二段确认的按钮文案（不传则复用 confirmLabel） */
  confirmArmedLabel?: string;
  cancelLabel?: string;
  /** 危险操作（确认按钮用 danger 色 + 两段式武装确认） */
  danger?: boolean;
  /** 确认中（禁用按钮 + 转圈） */
  busy?: boolean;
}

export function ConfirmDialog({
  open,
  onClose,
  onConfirm,
  title,
  message,
  confirmLabel,
  confirmArmedLabel,
  cancelLabel = '取消',
  danger = false,
  busy = false,
}: ConfirmDialogProps) {
  const [armed, setArmed] = useState(false);
  const [armSeconds, setArmSeconds] = useState(0);
  const disarmTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const armInterval = useRef<ReturnType<typeof setInterval> | null>(null);

  // 每次打开（或关闭）都回到未武装状态
  useEffect(() => {
    setArmed(false);
    setArmSeconds(0);
    if (disarmTimer.current) clearTimeout(disarmTimer.current);
    if (armInterval.current) clearInterval(armInterval.current);
  }, [open]);

  useEffect(() => {
    return () => {
      if (disarmTimer.current) clearTimeout(disarmTimer.current);
      if (armInterval.current) clearInterval(armInterval.current);
    };
  }, []);

  if (!open) return null;

  const disarm = () => {
    setArmed(false);
    setArmSeconds(0);
    if (disarmTimer.current) {
      clearTimeout(disarmTimer.current);
      disarmTimer.current = null;
    }
    if (armInterval.current) {
      clearInterval(armInterval.current);
      armInterval.current = null;
    }
  };

  const handleConfirm = () => {
    if (busy) return;
    if (danger && !armed) {
      setArmed(true);
      setArmSeconds(Math.ceil(ARM_TIMEOUT_MS / 1000));
      armInterval.current = setInterval(() => {
        setArmSeconds((s) => (s > 0 ? s - 1 : 0));
      }, 1000);
      disarmTimer.current = setTimeout(disarm, ARM_TIMEOUT_MS);
      return;
    }
    void onConfirm();
  };

  return (
    <Modal onClose={onClose} label="确认操作" maxWidthClassName="max-w-[440px]">
      <div className="px-7 sm:px-8 py-7">
        <h2 className="font-serif-cn text-[20px] font-bold text-ink-strong tracking-tight leading-snug pr-6">
          {title}
        </h2>
        <div className="font-ui text-[14px] text-ink-muted leading-relaxed mt-3 mb-6">
          {message}
        </div>
        <div className="flex justify-end gap-2.5 font-ui">
          <button
            onClick={onClose}
            disabled={busy}
            className="px-4 py-2 rounded-md border border-rule text-ink bg-paper hover:border-ink-soft hover:bg-paper-deep text-[13px] cursor-pointer transition-all disabled:opacity-50 disabled:cursor-not-allowed"
          >
            {cancelLabel}
          </button>
          <button
            onClick={handleConfirm}
            disabled={busy}
            aria-pressed={danger && armed}
            className={`px-4 py-2 rounded-md border text-[13px] cursor-pointer transition-all inline-flex items-center gap-1.5 disabled:opacity-60 disabled:cursor-not-allowed ${
              danger
                ? armed
                  ? 'border-danger bg-danger text-paper shadow-[0_0_0_3px_rgba(160,51,51,0.15)]'
                  : 'border-danger bg-danger text-paper hover:opacity-90'
                : 'border-accent bg-accent text-paper hover:opacity-90'
            }`}
          >
            {busy && (
              <span className="inline-block w-3.5 h-3.5 rounded-full border-2 border-paper/60 border-t-paper animate-spin" />
            )}
            {danger && armed
              ? `${confirmArmedLabel ?? '确认删除（再点一次）'} ${armSeconds}s`
              : confirmLabel}
          </button>
        </div>
      </div>
    </Modal>
  );
}
