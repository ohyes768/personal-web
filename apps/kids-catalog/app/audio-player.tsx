"use client";

import {useEffect, useRef, useState} from "react";

type Track = {file: string; title: string};

type CollectionPlayerProps = {folder: string; title: string; onClose: () => void};

// 设备歌单浏览器播放：nginx /kids-audio/ 直接服务合集音频（Range 支持拖动进度）。
// 中文目录/文件名必须逐段 encodeURIComponent，否则 <audio src> 会 404。
function trackUrl(folder: string, file: string) {
  return `/kids-audio/${encodeURIComponent(folder)}/${encodeURIComponent(file)}`;
}

// 秒 → "m:ss"（超过 1 小时则 "h:mm:ss"）。
function fmtTime(total: number) {
  if (!Number.isFinite(total) || total < 0) return "0:00";
  const s = Math.floor(total % 60), m = Math.floor(total / 60) % 60, h = Math.floor(total / 3600);
  const mm = h ? String(m).padStart(2, "0") : String(m);
  return h ? `${h}:${mm}:${String(s).padStart(2, "0")}` : `${m}:${String(s).padStart(2, "0")}`;
}

// 底部悬浮播放条：固定在视口底部，页面级单例。
// 切 tab / 离开页面时组件卸载 → 音频停止（不做跨页续播）。
// 控件是自定义的（不用原生 <audio controls>）：浏览器默认蓝灰控件与暖纸世界冲突。
export default function CollectionPlayer({folder, title, onClose}: CollectionPlayerProps) {
  const [tracks, setTracks] = useState<Track[] | null>(null);
  const [error, setError] = useState("");
  // 单首音频加载/解码失败（文件缺失、格式不支持）：提示而不是静默停住。
  const [playError, setPlayError] = useState("");
  // 同合集连续解码失败计数：蜻蜓/喜马拉雅部分源是 HE-AACv2（伪装 .mp3），
  // Chromium 系浏览器解不了但音频盒子解得了——≥2 首失败就升级为合集级提示，别逐曲刷屏。
  const decodeFailRef = useRef(0);
  const [index, setIndex] = useState(0);
  const [paused, setPaused] = useState(true);
  const [currentSec, setCurrentSec] = useState(0);
  const [durationSec, setDurationSec] = useState(0);
  const audioRef = useRef<HTMLAudioElement>(null);
  const seekRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    let active = true;
    // 换合集即换源：旧曲目状态不能带到新合集（组件也可能被复用而没卸载）。
    setTracks(null);
    setError("");
    setPlayError("");
    decodeFailRef.current = 0;
    setIndex(0);
    setPaused(true);
    setCurrentSec(0);
    setDurationSec(0);
    fetch(`/api/kids/collections/${encodeURIComponent(folder)}/tracks`, {cache: "no-store"})
      .then(async response => {
        const data = await response.json();
        if (!active) return;
        if (!response.ok) {
          throw new Error(typeof data.detail === "string" ? data.detail
            : data.detail?.message || "曲目列表读取失败");
        }
        setTracks(data.tracks);
      })
      .catch((e: unknown) => {
        if (active) setError(e instanceof Error ? e.message : "曲目列表读取失败");
      });
    return () => {active = false;};
  }, [folder]);

  const goTo = (next: number) => {
    setPlayError("");
    setCurrentSec(0);
    setDurationSec(0);
    setIndex(next);
  };

  // 切曲后自动续播：换 src 的 audio 不会自己播，且换源前旧的 play() 会 reject，
  // 所以在 canplay 上补一次 play，被中断的 Promise 只忽略 AbortError。
  const ensurePlaying = () => {
    const audio = audioRef.current;
    if (!audio) return;
    audio.play().catch((e: unknown) => {
      if (e instanceof DOMException && e.name === "AbortError") return;
    });
  };
  useEffect(() => {
    if (tracks === null || paused) return;
    ensurePlaying();
  }, [index, tracks, paused]);

  // 键盘控制播放条：Space 播放/暂停，←/→ 切上一首/下一首。
  // 焦点在输入框等可编辑元素、或按钮/开关等会响应 Space 的控件上时不拦截，避免打断打字或双触发。
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (tracks === null) return;
      const last = tracks.length - 1;
      const target = e.target as HTMLElement | null;
      if (target && (target.closest("button, summary, a, [role=button], [role=checkbox]")
        || target.isContentEditable
        || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName))) return;
      if (e.code === "Space") {
        e.preventDefault();
        const audio = audioRef.current;
        if (audio && tracks[index]) audio.paused ? void audio.play() : audio.pause();
      } else if (e.key === "ArrowLeft") {
        if (index > 0) goTo(Math.max(0, index - 1));
      } else if (e.key === "ArrowRight") {
        if (index < last) goTo(Math.min(last, index + 1));
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [index, tracks]);

  if (error) {
    return <div className="player-dock" role="status">
      <div className="player-dock-inner">
        <span className="player-dock-error">{error}</span>
        <button type="button" className="secondary" onClick={onClose}>收起</button>
      </div>
    </div>;
  }
  if (tracks === null) {
    return <div className="player-dock" role="status">
      <div className="player-dock-inner"><span>正在读取曲目列表…</span></div>
    </div>;
  }
  const current = tracks[index];
  const last = tracks.length - 1;

  // 顺序播完即止：最后一首结束时不再前进（没有下一首时播放自然结束）。
  return <div className="player-dock">
    <div className="player-dock-inner">
      <div className="player-dock-info">
        <b title={title}>{title}</b>
        <small aria-live="polite">{tracks.length
          ? `${index + 1}/${tracks.length} 首${current ? ` · ${current.title}` : ""}`
          : "没有可播放的音频"}</small>
        {playError && <small role="alert" className="player-dock-error">{playError}</small>}
        <span className="visually-hidden" aria-live="polite">{paused ? "已暂停" : "播放中"}</span>
        <small className="player-dock-kbd">空格 播放/暂停 · ←→ 切曲</small>
      </div>
      <audio key={current?.file ?? ""} ref={audioRef}
        src={current ? trackUrl(folder, current.file) : undefined}
        autoPlay preload="none" playsInline
        onPause={() => setPaused(true)}
        onCanPlay={ensurePlaying}
        onTimeUpdate={() => {
          const a = audioRef.current;
          if (a) setCurrentSec(a.currentTime);
        }}
        onLoadedMetadata={() => {
          const a = audioRef.current;
          if (a) setDurationSec(a.duration);
        }}
        onEnded={() => goTo(index < last ? index + 1 : index)}
        onError={() => {
          if (!current) return;
          // 媒体错误分两类：码流完全解不出（常见于平台换编码后扩展名与内容不符，
          // 如 HE-AACv2 伪装 .mp3——重新下载也改不了编码，浏览器解不了但音频盒子能播）
          // 其余（缺文件等）→ 同样跳过下一首。
          const noStream = (audioRef.current?.error?.code ?? 0) === 4;
          // 最后一首失败时「下一首」是禁用按钮，不能把用户指向死控件。
          const skip = index < last ? "，已为你跳到下一首" : "，点「曲目」换一首";
          if (noStream) {
            decodeFailRef.current += 1;
            if (decodeFailRef.current >= 2) {
              // 连续失败说明是整个合集的编码问题：升级成合集级说明，停止逐曲跳刷屏。
              setPlayError(`这个合集的编码浏览器暂时解不了，但你的音频盒子能正常播放。`);
              return;
            }
            if (index < last) goTo(index + 1);
            setPlayError(`《${current.title}》无法解码，可能编码与扩展名不符${skip}。若多首都这样，用音频盒子试听即可。`);
            return;
          }
          if (index < last) goTo(index + 1);
          setPlayError(`《${current.title}》播放失败${skip}`);
        }}
        onPlay={() => { decodeFailRef.current = 0; setPaused(false); }}/>
      <div className="player-dock-controls">
        <button type="button" className="dock-play" aria-label={paused ? "播放" : "暂停"}
          disabled={tracks.length === 0}
          onClick={() => {
            const a = audioRef.current;
            if (a && tracks[index]) a.paused ? void a.play() : a.pause();
          }}>{paused ? "播放" : "暂停"}</button>
        <span className="player-dock-time" aria-hidden="true">{fmtTime(currentSec)}</span>
        <input ref={seekRef} type="range" className="player-dock-seek"
          min={0} max={Math.max(1, Math.floor(durationSec))} step={1}
          value={Math.min(currentSec, Math.max(1, Math.floor(durationSec)))}
          disabled={tracks.length === 0 || !Number.isFinite(durationSec)}
          aria-label="播放进度"
          onChange={e => {
            const a = audioRef.current;
            const v = Number(e.target.value);
            if (a) {
              if (Number.isFinite(a.duration)) a.currentTime = v;
              setCurrentSec(v);
            }
          }}/>
        <span className="player-dock-time" aria-hidden="true">{fmtTime(durationSec)}</span>
      </div>
      <div className="player-dock-actions">
        <button type="button" className="secondary" disabled={index === 0}
          onClick={() => goTo(Math.max(0, index - 1))}>上一首</button>
        <button type="button" className="secondary" disabled={tracks.length === 0 || index >= last}
          onClick={() => goTo(Math.min(last, index + 1))}>下一首</button>
        {tracks.length > 1 && <details className="player-dock-tracks">
          <summary>曲目</summary>
          <ol>{tracks.map((track, i) => <li key={track.file}>
            <button type="button" className={i === index ? "current" : ""}
              aria-current={i === index ? "true" : undefined} onClick={() => goTo(i)}>
              {track.title}
            </button>
          </li>)}</ol>
        </details>}
        <button type="button" className="secondary" onClick={onClose}>收起</button>
      </div>
    </div>
  </div>;
}
