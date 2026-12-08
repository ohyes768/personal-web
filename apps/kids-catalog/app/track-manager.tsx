"use client";
import {useCallback,useEffect,useRef,useState} from "react";
type Track={file:string;title:string;size:number};
type Props={album:{id:number;title:string};onClose:()=>void;onChanged:()=>void};
const fmt=(n:number)=>n>=1048576?`${(n/1048576).toFixed(1)} MB`:n>0?`${Math.max(1,Math.round(n/1024))} KB`:"";
// 已下载曲目管理弹窗：目录即事实源，删除直接删文件；误删可「撤销」（重新下载该曲目）。
export default function TrackManager({album,onClose,onChanged}:Props){
  const [tracks,setTracks]=useState<Track[]|null>(null);
  const [error,setError]=useState("");
  const [note,setNote]=useState("");
  const [busy,setBusy]=useState("");
  const [removedCount,setRemovedCount]=useState(0);
  const closeRef=useRef<HTMLButtonElement>(null);
   const modalRef=useRef<HTMLDivElement>(null);
  const prevFocus=useRef<HTMLElement|null>(null);
  const load=useCallback(async()=>{const response=await fetch(`/api/kids/albums/${album.id}/tracks`,{cache:"no-store"});if(!response.ok)throw new Error("曲目读取失败");const data=await response.json();setTracks(data.tracks)},[album.id]);
  useEffect(()=>{load().catch(e=>setError(e instanceof Error?e.message:"曲目读取失败"))},[load]);
  // 打开时把焦点移进弹窗，关闭时归还给触发按钮；Esc 关闭。
  useEffect(()=>{prevFocus.current=document.activeElement as HTMLElement;closeRef.current?.focus();const onKey=(e:KeyboardEvent)=>{if(e.key==="Escape"){onClose();return}if(e.key!=="Tab")return;const modal=modalRef.current;if(!modal)return;const focusables=Array.from(modal.querySelectorAll<HTMLElement>('button, input, a[href], [tabindex]:not([tabindex="-1"])' )).filter(el=>!el.hasAttribute('disabled')&&el.offsetParent!==null);if(focusables.length===0)return;const first=focusables[0],last=focusables[focusables.length-1];const active=document.activeElement as HTMLElement|null;if(e.shiftKey&&(active===first||!modal.contains(active))){e.preventDefault();last.focus()}else if(!e.shiftKey&&active===last){e.preventDefault();first.focus()}};window.addEventListener("keydown",onKey);return()=>{window.removeEventListener("keydown",onKey);(prevFocus.current??document.body).focus?.()}},[onClose]);
  // 每次删除都需两步确认：删曲会把合集标记为「未确认」，代价不轻，第一首就确认。
   // removedCount 仅用于提示已删多少首。
  const [confirmingFile,setConfirmingFile]=useState<string|null>(null);
  // 撤销=重新下载刚删的那首（后端 queue 对已有文件跳过、只补缺的），不是假回滚。
  const [lastDeleted,setLastDeleted]=useState<string|null>(null);
  const [undoing,setUndoing]=useState(false);
  const remove=async(file:string)=>{
   if(confirmingFile!==file){setConfirmingFile(file);return}
   setConfirmingFile(null);setBusy(file);setError("");setNote("");try{const response=await fetch(`/api/kids/albums/${album.id}/tracks`,{method:"DELETE",headers:{"Content-Type":"application/json"},body:JSON.stringify({file})});const data=await response.json().catch(()=>({}));if(!response.ok)throw new Error(typeof data.detail==="string"?data.detail:"删除失败");await load();onChanged();setRemovedCount(c=>c+1);setLastDeleted(file);setNote("已删除。该合集在设备歌单里将标记为「未确认」，重新生成歌单前可先「确认保留曲目」。")}catch(e){setError(e instanceof Error?e.message:"删除失败")}finally{setBusy("")}};
  const undo=async()=>{if(!lastDeleted||undoing)return;setUndoing(true);setError("");setNote("");try{const response=await fetch(`/api/kids/albums/${album.id}/download`,{method:"POST"});if(!response.ok)throw new Error("撤销失败：重新下载入队失败");setLastDeleted(null);setNote("已撤销：正在重新下载刚才删除的曲目，完成后请再次核对。")}catch(e){setError(e instanceof Error?e.message:"撤销失败")}finally{setUndoing(false)}};
  return <div className="modal-overlay" onClick={onClose} role="presentation"><div ref={modalRef} className="modal" role="dialog" aria-modal="true" aria-label={`管理《${album.title}》曲目`} onClick={e=>e.stopPropagation()}>
   <header className="modal-head"><b>《{album.title}》</b><button ref={closeRef} type="button" className="modal-close" onClick={onClose} aria-label="关闭">×</button></header>
   {tracks===null?<p role="status" className="modal-tip">正在读取曲目…</p>:tracks.length===0?<p className="modal-tip">该合集还没有下载文件。</p>:<ul className="track-list">{tracks.map(t=><li key={t.file}><span className="track-title">{t.title}</span><span className="track-size">{fmt(t.size)}</span>{confirmingFile===t.file
     ?<>
        <button type="button" className="secondary track-delete" disabled={busy===t.file} onClick={()=>remove(t.file)}>确认删除</button>
        <button type="button" className="secondary track-delete" onClick={()=>setConfirmingFile(null)}>取消</button>
       </>
     :<button type="button" className="secondary track-delete" disabled={busy===t.file} onClick={()=>remove(t.file)}>{busy===t.file?"删除中…":"删除"}</button>}</li>)}</ul>}
   {note&&<div className="modal-note-row"><p className="message" role="status">{note}</p>{lastDeleted&&!undoing&&<button type="button" className="secondary track-delete" disabled={undoing} onClick={()=>undo()}>{undoing?"撤销中…":"撤销"}</button>}</div>}
   {error&&<p className="message" role="alert">{error}</p>}
   <footer><small className="modal-tip">删除的曲目可通过卡片上的「补全下载」重新下载找回（已有文件不会重复下载）；已生成设备歌单的合集，删除后需重新生成歌单。</small></footer>
  </div></div>;
}
