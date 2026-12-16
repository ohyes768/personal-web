'use client';

import { useEffect, useRef, type ReactNode } from 'react';

/** 名单详情共用弹窗；原生 dialog 管理焦点约束及关闭后的焦点恢复。 */
export default function DirectoryDialog({ title, onClose, children, footer, actions }: {
  title: string; onClose: () => void; children: ReactNode; footer?: ReactNode; actions?: ReactNode;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    const overflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      element?.close();
      document.body.style.overflow = overflow;
    };
  }, []);
  // F10: 原生 dialog 的 Esc 走 cancel 事件(下面 onCancel 转给 onClose);
  // 点击遮罩不会自动关闭, 这里补上——只有关掉弹窗本身才算「点了外面」,
  // 内容区的点击不触发
  const onOverlayClick = (event: React.MouseEvent<HTMLDialogElement>) => {
    if (event.target === event.currentTarget) onClose();
  };
  return <dialog ref={dialog} className="directory-detail directory-detail-dialog" aria-label={title}
    onCancel={event => { event.preventDefault(); onClose(); }}
    onClick={onOverlayClick}>
    <div className="directory-source-heading directory-dialog-heading"><h3>{title}</h3>
      <div className="directory-dialog-heading-actions">{actions}
        <button autoFocus type="button" className="btn btn-secondary" onClick={onClose}>关闭</button></div></div>
    <div className="directory-dialog-content">{children}</div>
    {footer && <footer className="directory-dialog-footer">{footer}</footer>}
  </dialog>;
}
