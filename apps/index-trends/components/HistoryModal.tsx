"use client";

/** 历史回溯弹框：把原历史回溯 Tab 放进全屏遮罩，窗口选择在弹框内完成。
 *
 * ESC 或点击遮罩关闭；内容即 HistoryTab，URL ?history=1 可直达打开。
 */
import { useEffect, useRef } from "react";
import HistoryTab from "./HistoryTab";
import { useFocusTrap } from "./useFocusTrap";
import type { HistoryOverview } from "../lib/types";

interface Props {
  code: string;
  overview: HistoryOverview;
  selected: string;
  onSelect: (stableId: string) => void;
  reloadKey: number;
  onClose: () => void;
}

export default function HistoryModal({
  code,
  overview,
  selected,
  onSelect,
  reloadKey,
  onClose,
}: Props) {
  const panelRef = useRef<HTMLDivElement | null>(null);
  useFocusTrap(true, panelRef);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    document.body.style.overflow = "hidden";
    return () => {
      window.removeEventListener("keydown", onKey);
      document.body.style.overflow = "";
    };
  }, [onClose]);

  return (
    <div className="modal-backdrop" onClick={onClose} role="presentation">
      <div
        className="modal-panel"
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-label="历史回溯"
        tabIndex={-1}
        onClick={(e) => e.stopPropagation()}
      >
        <header className="modal-head">
          <h2>历史回溯</h2>
          <button type="button" className="modal-close" onClick={onClose} aria-label="关闭">
            ✕
          </button>
        </header>
        <div className="modal-body">
          <HistoryTab
            code={code}
            overview={overview}
            selected={selected}
            onSelect={onSelect}
            reloadKey={reloadKey}
          />
        </div>
      </div>
    </div>
  );
}
