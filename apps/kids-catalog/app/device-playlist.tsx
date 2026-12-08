"use client";

import {useCallback, useEffect, useState} from "react";
import CollectionPlayer from "./audio-player";
import CandidatePicker, {type Candidate} from "./candidate-picker";
import {describeGeneration, type IntegrationState} from "./generation-progress";
import {type PlayingCollection} from "./playing";

type Entry = {number: number; title: string; track_count: number};
type Published = {number: number; title: string; folder: string};
type Snapshot = {revision: string; generated_at: string; items: Entry[]};
type Skipped = {title: string; folder?: string; reason: string; code: string};
type DirectoryState = {
  snapshot: Snapshot | null;
  generation: {status: "idle" | "running" | "done" | "failed"; error: string | null; skipped: Skipped[]; integration?: IntegrationState};
  candidates?: Candidate[];
  published?: Published[];
  previous?: {generated_at: string | null; count: number; titles: string[]};
};

async function request<T>(path: string, options?: RequestInit): Promise<T> {
  const response = await fetch(`/api/kids/collections${path}`, {cache: "no-store", ...options});
  const data = await response.json();
  if (!response.ok) {
    const detail = data.detail;
    throw new Error(typeof detail === "string" ? detail : detail?.message || "歌单操作失败，请重试");
  }
  return data;
}

export default function DevicePlaylist() {
  const [state, setState] = useState<DirectoryState | null>(null);
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [message, setMessage] = useState("");
  // 重生成与恢复上一版都改编号，用内联两步确认（不弹原生框）。
  const [armingRegen, setArmingRegen] = useState(false);
  const [armingRestore, setArmingRestore] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const [confirmingAll, setConfirmingAll] = useState(false);
  // 只记取消勾选的合集：新出现的合集默认勾上。
  // 用 localStorage 按 folder 持久化，切 tab / 刷新都不会丢（此前是内存 state，切走再回来就重置）。
  const [unchecked, setUnchecked] = useState<Set<string>>(() => {
    try { return new Set(JSON.parse(localStorage.getItem("kids-unchecked") || "[]") as string[]); }
    catch { return new Set(); }
  });
  useEffect(() => {
    try { localStorage.setItem("kids-unchecked", JSON.stringify([...unchecked])); } catch {}
  }, [unchecked]);
  // 浏览器播放：底部悬浮播放条是页面级单例，候选区与设备歌单表共用这一状态。
  const [playing, setPlaying] = useState<PlayingCollection | null>(null);
  const startPlayback = (folder: string, title: string) => setPlaying({folder, title});
  const stopPlayback = () => setPlaying(null);
  const load = useCallback(async () => {
    const next = await request<DirectoryState>("");
    setState(next);
    return next;
  }, []);

  useEffect(() => {
    let active = true;
    request<DirectoryState>("").then(next => {
      if (active) setState(next);
    }).catch(() => {
      if (active) setMessage("设备歌单读取失败，请重新读取或稍后重试。");
    }).finally(() => {
      if (active) setLoading(false);
    });
    return () => { active = false; };
  }, []);

  const running = state?.generation.status === "running";
  const progress = describeGeneration(state?.generation);
  useEffect(() => {
    if (!running) return;
    let active = true;
    const timer = setInterval(() => {
      request<DirectoryState>("").then(next => {
        if (active) {setState(next); setMessage("");}
      }).catch(() => {
        if (active) setMessage("暂时无法读取生成结果，正在重试；屏幕仍使用上一份歌单。");
      });
    }, 2000);
    return () => {active = false; clearInterval(timer);};
  }, [running]);

  const candidates = state?.candidates ?? [];
  // 设备歌单快照只带标题，浏览器播放要用本地目录名（folder）：
  // 优先用服务端给的已发布目录，其次按标题回查本月候选（旧接口的兜底）。
  const folderOfTitle = new Map(candidates.map(row => [row.title, row.folder]));
  const folderOfNumber = new Map((state?.published ?? []).map(row => [row.number, row.folder]));
  const selection = candidates.filter(row => !unchecked.has(row.folder)).map(row => row.folder);
  // 预览必须如实：勾选但未确认的合集服务端会跳过（进"未加入"区），不能算进"将加入"。
  const checkedRows = candidates.filter(row => !unchecked.has(row.folder));
  const willAddCount = checkedRows.filter(row => row.confirmed).length;
  const pendingCheckCount = checkedRows.length - willAddCount;
  const toggle = (folder: string) => {
    setUnchecked(previous => {
      const next = new Set(previous);
      if (next.has(folder)) next.delete(folder); else next.add(folder);
      return next;
    });
  };
  const setAll = (checked: boolean) =>
    setUnchecked(checked ? new Set() : new Set(candidates.map(row => row.folder)));

  // 两步确认的 6 秒回退：没点第二下就自动放下，不逼用户当场决定。
  useEffect(() => {
    if (!armingRegen && !armingRestore) return;
    const t = window.setTimeout(() => { setArmingRegen(false); setArmingRestore(false); }, 6000);
    return () => clearTimeout(t);
  }, [armingRegen, armingRestore]);

  const generate = async () => {
    if (selection.length === 0) {
      setMessage("请至少选择一个合集再生成歌单。");
      return;
    }
    // 全部勾选项都待核对时服务端会一个都不加入，却显示"已生成"——
    // 在按钮前就拦住，并点名哪些合集、该点哪个按钮。
    if (willAddCount === 0) {
      const names = checkedRows.map(row => `《${row.title}》`).join("、");
      setMessage(`勾选的 ${checkedRows.length} 个合集都还没核对保留曲目（${names}），点了也不会加入。先点它们旁边的「核对保留曲目」，再回来生成。`);
      return;
    }
    // 已有歌单时重新生成会重排编号：内联两步确认（首次生成不打断）。
    // 现在可以「恢复上一版」，但盒子要按新编号重新核对，代价照旧要说清。
    if (state?.snapshot && state.snapshot.items.length > 0) {
      if (!armingRegen) {
        setArmingRegen(true);
        setMessage("重新生成会重排编号，盒子里按旧编号找歌会找不到。再点一次「生成歌单」确认。");
        return;
      }
      setArmingRegen(false);
    }
    setSubmitting(true);
    setMessage("");
    try {
      await request("/generate", {method: "POST", headers: {"Content-Type": "application/json"},
        body: JSON.stringify({folders: selection})});
      // Keep polling even when the first status request fails after acceptance.
      setState(previous => ({snapshot: previous?.snapshot ?? null,
        generation: {status: "running", error: null, skipped: []}}));
      await load();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "生成歌单失败，请重试");
      await load().catch(() => {});
    } finally {
      setSubmitting(false);
    }
  };

  const confirm = async (item: {folder?: string; title: string}) => {
    const folder = item.folder ?? item.title;
    setConfirming(folder);
    setMessage("");
    try {
      await request("/confirm", {method: "POST", headers: {"Content-Type": "application/json"},
        body: JSON.stringify({folder})});
      // 确认只写完成台账，重新读取让候选清单的“未确认”标记跟上；跳过项仍在服务端记录里。
      await load().catch(() => {});
      setMessage(`已核对《${item.title}》保留的曲目。现在点“生成歌单”就能把它加入设备。`);
      setState(previous => previous ? {...previous, generation: {...previous.generation,
        skipped: previous.generation.skipped.filter(row => row.title !== item.title)}} : previous);
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "确认失败，请重试");
    } finally {
      setConfirming(null);
    }
  };

  // 全部核对：逐个走和单条核对完全相同的服务端流程，只是省掉逐个点击。
  const confirmAll = async () => {
    const pending = candidates.filter(row => !row.confirmed);
    if (pending.length === 0 || confirming !== null) return;
    setConfirmingAll(true);
    setMessage("");
    let ok = 0;
    try {
      for (const row of pending) {
        await request("/confirm", {method: "POST", headers: {"Content-Type": "application/json"},
          body: JSON.stringify({folder: row.folder})});
        ok += 1;
      }
      await load().catch(() => {});
      setState(previous => previous ? {...previous, generation: {...previous.generation,
        skipped: []}} : previous);
      setMessage(`已核对 ${ok} 个合集保留的曲目。现在点“生成歌单”就能把它们加入设备。`);
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "核对失败，请重试");
      await load().catch(() => {});
    } finally {
      setConfirmingAll(false);
    }
  };

  const restore = async () => {
    if (!state?.previous || !armingRestore) return;
    setRestoring(true);
    setMessage("");
    try {
      await request("/restore", {method: "POST"});
      await load().catch(() => {});
      setMessage(`已恢复到 ${state.previous.count} 个合集的上一版歌单；编号可能变化，请打开盒子看一眼。再点一次「恢复」可以切回新版。`);
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "恢复失败，请重试");
      await load().catch(() => {});
    } finally {
      setRestoring(false);
      setArmingRestore(false);
    }
  };

  const snapshot = state?.snapshot;
  const previous = state?.previous;
  return <section className="device-playlist" aria-labelledby="device-playlist-heading" aria-busy={loading || running || submitting}>
    <div className="playlist-heading">
      <div>
        <h2 id="device-playlist-heading">生成设备歌单</h2>
        <p>勾选已下载或主动精简的合集，曲目少的排在前面。</p>
      </div>
      <div className="playlist-heading-side">
        {candidates.length > 0 && <small className="playlist-preview" aria-live="polite">将加入 {willAddCount} 个{pendingCheckCount > 0 ? ` · ${pendingCheckCount} 个待核对（先「核对保留曲目」）` : ""}</small>}
        <button disabled={loading || submitting || running || confirming !== null}
          aria-busy={armingRegen || undefined} onClick={generate}>
          {submitting || running ? "正在生成…" : armingRegen ? "再点一次：确认重新生成（编号会变）" : "生成歌单"}
        </button>
        {armingRegen && <button type="button" className="secondary" onClick={() => { setArmingRegen(false); setMessage(""); }}>算了</button>}
      </div>
    </div>
    <details className="playlist-note-fold">
      <summary>关于编号：给设备送歌的规则（点开一次就够）</summary>
      <p className="playlist-note">重新生成后，编号可能调整。设备按同一版本的编号查询合集名称——相当于你家音频盒子按编号找歌，编号变化后盒子会找不到歌。重新生成后请打开盒子看一眼：能列出新编号的合集、点一首能出声，就说明送歌成功。</p>
    </details>
    {loading && <p role="status">正在读取设备歌单…</p>}
    {message && <p className="message" role="status">{message}</p>}
    {!loading && !state && <button className="secondary" onClick={() => load().then(() => setMessage("")).catch(() => setMessage("歌单读取失败，请稍后重试"))}>重新读取</button>}
    {progress && <>
      <p className={`message ${progress.tone === "success" ? "success" : progress.tone === "warning" ? "warning" : ""}`} role={progress.tone === "warning" ? "alert" : "status"}>{progress.message}</p>
      {progress.stages && <ol className="gen-stages" aria-label="生成进度">{progress.stages.map(item => <li key={item.label} className={item.state}>{item.label}</li>)}</ol>}
    </>}
    {!!state?.generation.integration?.metadata_errors?.length && <ul aria-label="音频信息处理提示">
      {state.generation.integration.metadata_errors.map(item => <li key={item.title}>{item.title}：{item.message}</li>)}
    </ul>}
    {!loading && <CandidatePicker candidates={candidates} unchecked={unchecked}
      disabled={running || submitting} playing={playing?.folder ?? null}
      onPlay={startPlayback} onStop={stopPlayback}
      onToggle={toggle} onSetAll={setAll}
      onConfirm={confirm} confirming={confirming}
      onConfirmAll={confirmAll} confirmingAll={confirmingAll} />}
    {snapshot ? <details className="playlist-current" open>
      <summary>当前设备歌单（{snapshot.items.length} 个合集）</summary>
      <div className="playlist-stamp">{snapshot.items.length} 个合集 · 生成于 {new Date(snapshot.generated_at).toLocaleString("zh-CN")}</div>
      {previous && previous.count > 0 && <>
        {armingRestore
          ? <p className="message warning" role="alert">上一版有 {previous.count} 个合集（生成于 {previous.generated_at ? new Date(previous.generated_at).toLocaleString("zh-CN") : "未知时间"}）。再点一次「恢复上一版」，设备会重新同步；再点一次可以切回新版。</p>
          : <p className="playlist-note">上一版：{previous.count} 个合集{previous.generated_at ? ` · ${new Date(previous.generated_at).toLocaleString("zh-CN")}` : ""}。重新生成弄乱了？可以换回去。</p>}
        <div className="playlist-restore">
          <button className="secondary" disabled={running || submitting || restoring}
            aria-busy={armingRestore || undefined}
            onClick={() => { if (!armingRestore) { setArmingRestore(true); return; } void restore(); }}>
            {restoring ? "正在恢复…" : armingRestore ? "再点一次：确认恢复上一版" : "恢复上一版"}
          </button>
          {armingRestore && <button className="secondary" onClick={() => setArmingRestore(false)}>算了</button>}
        </div>
      </>}
      <div className="playlist-table-wrap"><table className="playlist-table">
        <caption className="visually-hidden">设备当前歌单，按曲目数从少到多排列</caption>
        <thead><tr><th scope="col">编号</th><th scope="col">合集名称</th><th scope="col">曲目数</th><th scope="col">操作</th></tr></thead>
        <tbody>{snapshot.items.map(item => {
          const folder = folderOfNumber.get(item.number) ?? folderOfTitle.get(item.title);
          return <tr key={item.number}>
            <td className="playlist-number">{item.number}</td><td>{item.title}</td><td>{item.track_count} 首</td>
            <td>{folder
              ? (playing?.folder === folder
                ? <button type="button" className="secondary" onClick={stopPlayback}>停止</button>
                : <button type="button" className="secondary" title="在浏览器里播放该合集" disabled={running || submitting}
                  onClick={() => startPlayback(folder, item.title)}>播放</button>)
              : <span className="playlist-unplayable">不可播 · 上月下载</span>}</td>
          </tr>;
        })}</tbody>
      </table></div>
    </details> : !loading && <p className="playlist-empty">还没有设备歌单。下载完成后，勾选合集并点击“生成歌单”。</p>}
    {!loading && state?.generation && !!state.generation.skipped.length && <details className="playlist-skipped" open>
      <summary>未加入歌单的合集（{state.generation.skipped.length}）</summary>
      {state.generation.skipped.some(item => item.code === "unconfirmed") && <p className="playlist-note">
        删过歌的合集会跳过，不加入歌单：点「核对保留曲目」确认剩下的歌没问题后，再点「生成歌单」就会加入。</p>}
      <ul>{state.generation.skipped.map(item => <li key={item.title}>
        <div><strong>{item.title}</strong><small>{item.code === "unconfirmed"
          ? "删过歌，先核对保留曲目就能加入"
          : item.code === "incomplete" ? "下载还没完成，完成后就能加入"
          : item.reason}</small></div>
        {(item.code === "unconfirmed" || item.code === "incomplete") && <button className="secondary" disabled={running || submitting || confirming !== null}
          onClick={() => confirm(item)}>{confirming === (item.folder ?? item.title) ? "正在核对…" : "核对保留曲目"}</button>}
      </li>)}</ul>
    </details>}
    {/* 底部悬浮播放条：固定在视口底部，页面级单例；留白避免遮住最后一行内容。 */}
    {playing && <>
      <div className="player-spacer" aria-hidden="true"/>
      <CollectionPlayer folder={playing.folder} title={playing.title} onClose={stopPlayback}/>
    </>}
  </section>;
}
