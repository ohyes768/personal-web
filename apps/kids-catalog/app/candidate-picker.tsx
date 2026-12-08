"use client";

import {Fragment,useEffect,useRef} from "react";

export type Candidate = {folder: string; title: string; confirmed: boolean; track_count: number; source?: string; platform?: string};

type CandidatePickerProps = {candidates: Candidate[]; unchecked: Set<string>; disabled: boolean;
  playing: string | null; onPlay: (folder: string, title: string) => void; onStop: () => void;
  onToggle: (folder: string) => void; onSetAll: (checked: boolean) => void;
  onConfirm: (candidate: Candidate) => void; confirming: string | null;
  onConfirmAll?: () => void; confirmingAll?: boolean};

export default function CandidatePicker({candidates, unchecked, disabled, playing, onPlay, onStop, onToggle, onSetAll, onConfirm, confirming, onConfirmAll, confirmingAll}: CandidatePickerProps) {
  const selectedCount = candidates.filter(row => !unchecked.has(row.folder)).length;
  const allSelected = selectedCount === candidates.length;
  const pendingCount = candidates.filter(row => !row.confirmed).length;
  const boxRefs = useRef(new Map<string, HTMLInputElement>());
  // 键盘路径：↑/↓ 在候选勾选框之间移动，Space 勾选/取消——与全选、生成按钮连成完整键盘流。
  useEffect(() => {
    if (candidates.length === 0) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
      // 焦点在播放条（进度条的原生方向键语义）或其他可交互控件上时，不抢焦点。
      const active = document.activeElement as HTMLElement | null;
      if (active && (active.matches("input[type=range], input:not([type=checkbox]), select, textarea")
        || active.closest(".player-dock") || active.closest("button, summary, a"))) return;
      const boxes = Array.from(boxRefs.current.values());
      if (boxes.length === 0) return;
      const atBox = active?.matches("input[type=checkbox]") && boxes.includes(active as HTMLInputElement);
      if (!atBox) { boxes[0].focus(); event.preventDefault(); return; }
      const i = boxes.indexOf(active as HTMLInputElement);
      const next = boxes[(i + (event.key === "ArrowDown" ? 1 : boxes.length - 1)) % boxes.length];
      next.focus(); event.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [candidates.length]);
  // 浏览器播放：播放条是页面级单例（设备歌单页持有状态），这里只负责发起与停止。
  return <section className="playlist-candidates" aria-labelledby="candidate-heading">
    <div className="candidates-head">
      <h3 id="candidate-heading">选择要加入歌单的合集（{selectedCount}/{candidates.length}）</h3>
      {candidates.length > 0 && <div className="candidates-actions">
        <button className="secondary toggle-all" disabled={disabled}
          onClick={() => onSetAll(!allSelected)}>{allSelected ? "全不选" : "全选"}</button>
        {onConfirmAll && pendingCount > 0 && <button className="secondary toggle-all"
          disabled={disabled || confirming !== null || confirmingAll}
          onClick={onConfirmAll}>{confirmingAll ? `正在核对（${pendingCount} 个）…` : `全部核对（${pendingCount}）`}</button>}
      </div>}
    </div>
    {candidates.length === 0 && <p className="playlist-empty">还没有可加入歌单的合集，先下载音频；主动精简的合集也会显示在这里。</p>}
    {candidates.some(row => !row.confirmed) && <p className="playlist-note">删过歌的合集会标记「曲目待核对」：点「核对保留曲目」确认剩下的歌没问题后，再点「生成歌单」就会加入。</p>}
    <ul className="candidate-list">
      {candidates.map(row => <Fragment key={row.folder}>
        <li className="candidate-row">
        <label>
          <input type="checkbox" ref={el => { if (el) boxRefs.current.set(row.folder, el); else boxRefs.current.delete(row.folder); }}
            checked={!unchecked.has(row.folder)} disabled={disabled}
            onChange={() => onToggle(row.folder)} />
          <span className="candidate-title">{row.title}</span>
          {/* 来源徽章：标注来源与平台（如「榜单：喜马拉雅」「手动添加：网易云」）便于区分 */}
          {row.source === "manual"
            ? <span className="badge manual" title="通过粘贴链接手动导入的合集">手动添加{row.platform ? `：${row.platform}` : ""}</span>
            : <span className="badge chart" title="本月平台榜单采集的合集">榜单{row.platform ? `：${row.platform}` : ""}</span>}
        </label>
        {row.track_count > 0 && <span className="badge tracks"
          title={row.confirmed ? "已核对的曲目数" : "估计曲目数，以实际文件为准"}>{row.track_count} 首</span>}
        {!row.confirmed && <>
          <span className="badge unconfirmed" role="note" title="删过歌，核对后才能加入歌单" aria-label="曲目待核对：删过歌，点「核对保留曲目」后才能加入歌单">曲目待核对</span>
          <button className="secondary" disabled={disabled || confirming !== null}
            onClick={() => onConfirm(row)}>{confirming === row.folder ? "正在核对…" : "核对保留曲目"}</button>
        </>}
        {playing === row.folder
          ? <button className="secondary" onClick={onStop}>停止</button>
          : <button className="secondary" title="在浏览器里播放该合集" disabled={disabled}
            onClick={() => onPlay(row.folder, row.title)}>播放</button>}
      </li>
      </Fragment>)}
    </ul>
  </section>;
}
