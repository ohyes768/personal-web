"use client";
import {Suspense,useCallback,useEffect,useState,type FormEvent} from "react";
import {usePathname,useRouter,useSearchParams} from "next/navigation";
import DevicePlaylist from "./device-playlist";
import TrackManager from "./track-manager";
type Album={id:number;platform:string;title:string;url:string;age_evidence:string;age_confidence:string;sale_type?:number|null;source?:string;download_status:string;downloaded_tracks?:number;total_tracks?:number;track_count?:number|null;size_bytes?:number|null;reason?:string;last_seen?:string};
// 三个 tab：榜单（chart）与手动导入（manual）分开列，设备歌单的候选仍来自两者已下载的合集。
type Tab="catalog"|"manual"|"playlist";
type Filter="all"|"pending"|"done";
export default function Home(){
 // useSearchParams 需要 Suspense 边界，否则静态构建会报错。
 return <Suspense fallback={<main><p role="status">正在打开宝宝音频库…</p></main>}><KidsCatalog/></Suspense>;
}
function KidsCatalog(){
 const router=useRouter();const pathname=usePathname();const params=useSearchParams();
 const tab:Tab=params.get("tab")==="manual"?"manual":params.get("tab")==="playlist"?"playlist":"catalog";
 const switchTab=(next:Tab)=>router.push(`${pathname}?tab=${next}`,{scroll:false});
 const [albums,setAlbums]=useState<Album[]>([]);const [refreshing,setRefreshing]=useState(false);const [message,setMessage]=useState("");const [link,setLink]=useState("");const [importing,setImporting]=useState(false);
 const [managing,setManaging]=useState<Album|null>(null);
  const [loaded,setLoaded]=useState(false);
 const filter:Filter=params.get("filter")==="pending"||params.get("filter")==="done"?params.get("filter") as Filter:"all";
 const setFilter=(next:Filter)=>{const q=new URLSearchParams(params);q.set("tab",tab);q.set("filter",next);router.push(`${pathname}?${q.toString()}`,{scroll:false});};
 const [queued,setQueued]=useState<number|null>(null);
 
 useEffect(()=>{if(queued===null)return;const t=window.setTimeout(()=>setQueued(null),5000);return()=>clearTimeout(t)},[queued]);
 const load=useCallback(async()=>{const response=await fetch("/api/kids/albums",{cache:"no-store"});if(!response.ok)throw new Error("目录读取失败");const data=await response.json();setAlbums(data.albums);setLoaded(true)},[]);
 useEffect(()=>{load().catch(e=>setMessage(e.message))},[load]);
  // 首访 3 步引导：核心概念（下载→生成歌单→设备按编号取歌）第一次来才说，之后不再打扰。
  const [showOnboarding,setShowOnboarding]=useState(false);
  useEffect(()=>{try{if(!localStorage.getItem("kids-onboarded"))setShowOnboarding(true)}catch{}},[]);
  const dismissOnboarding=()=>{try{localStorage.setItem("kids-onboarded","1")}catch{};setShowOnboarding(false)};
  // tab 切换快捷键 Alt+1/2/3：高频操作不必 Tab×4 再 Enter。
  useEffect(()=>{const onKey=(e:KeyboardEvent)=>{if(!e.altKey||e.key!="1"&&e.key!="2"&&e.key!="3")return;e.preventDefault();switchTab(e.key==="1"?"catalog":e.key==="2"?"manual":"playlist")};window.addEventListener("keydown",onKey);return()=>window.removeEventListener("keydown",onKey)},[]);
 const busy=albums.some(x=>x.download_status==="queued"||x.download_status==="running");
 useEffect(()=>{if(!busy)return;const timer=setInterval(()=>load().catch(()=>{}),3000);return()=>clearInterval(timer)},[busy,load]);
 // 手动导入的专辑 source 恒为 manual；旧数据缺 source 字段时后端补 chart，因此按 !=="manual" 归入榜单。
 const chartAlbums=albums.filter(x=>x.source!=="manual");
 const manualAlbums=albums.filter(x=>x.source==="manual"); // 导入结果按后端返回的 job 状态措辞，重复导入已完成的专辑不说「开始下载」。
 const importMessage=(d:{title?:string;status?:string})=>d.status==="done"?`《${d.title}》已在目录中，无需重复下载`:d.status==="running"?`《${d.title}》正在下载中`:d.status==="queued"?`《${d.title}》已排队，等待下载`:d.status==="partial"?`《${d.title}》部分下载完成`:d.status==="failed"?`《${d.title}》下载失败，可在卡片上点重试`:d.status==="unavailable"?`《${d.title}》已被平台下架`:d.status==="skipped_paid"?`《${d.title}》为付费合集，已跳过`:`《${d.title}》开始下载`;
 // 曲数优先用下载时的实际列表数，未下载时用采集时的平台总数；大小只在有文件时显示。
 const trackBadge=(x:Album)=>["done","partial"].includes(x.download_status)?(x.downloaded_tracks||0):(x.total_tracks||x.track_count||0);
  // 曲数标“实”=下载完成后的实际清单数，“估”=平台目录的估计数，避免混读。  const trackBadgeLabel=(x:Album)=>{const n=trackBadge(x);if(n<=0)return"";return` ${n} 首${["done","partial"].includes(x.download_status)?" · 实":" · 估"}`};
 const sizeBadge=(x:Album)=>x.size_bytes&&x.size_bytes>0?`${(x.size_bytes/1048576).toFixed(1)} MB`:"";
 const refresh=async()=>{setRefreshing(true);setMessage("");try{const response=await fetch("/api/kids/refresh",{method:"POST"});const data=await response.json();if(!response.ok)throw new Error(data.detail||"获取失败");await load();setMessage(`已获取 ${data.count} 个本月合集`)}catch(e){setMessage(e instanceof Error?e.message:"获取失败")}finally{setRefreshing(false)}};
 const queue=async(id:number)=>{const response=await fetch(`/api/kids/albums/${id}/download`,{method:"POST"});if(!response.ok)throw new Error("入队失败，可点卡片重试");await load()};
  const cancel=async(id:number)=>{const response=await fetch(`/api/kids/albums/${id}/download/cancel`,{method:"POST"});if(!response.ok)throw new Error("取消失败");await load()};
   const cancelAll=async(rows:Album[])=>{const targets=rows.filter(x=>["queued","running"].includes(x.download_status));if(targets.length===0)return;try{await Promise.all(targets.map(x=>cancel(x.id)));await load();setMessage("已对队列中 "+targets.length+" 个合集发送取消")}catch{setMessage("部分取消失败，可逐张点卡片上的「取消」")}};
  // 批量：把当前列表里全部待下载/失败/可补全/已取消的合集一次入队（后端幂等，已在跑的不动）。
  const queueAll=async(all:Album[])=>{const targets=all.filter(downloadable);if(targets.length===0)return;const songs=targets.reduce((sum,x)=>sum+trackBadge(x),0);const mb=targets.reduce((sum,x)=>sum+(x.size_bytes||0),0)/1048576;const detail=`约 ${songs} 首${mb>0?`、合计约 ${mb.toFixed(1)} MB`:""}`;if(targets.length>=5&&!window.confirm(`将把 ${targets.length} 个合集（${detail}）加入下载队列。下载在后台逐集进行，期间可关闭页面，随时可点卡片上的「取消」。确认继续？`))return;try{await Promise.all(targets.map(x=>fetch(`/api/kids/albums/${x.id}/download`,{method:"POST"})));await load();setQueued(targets.length)}catch{setMessage("批量下载入队失败，可逐张点卡片上的按钮重试")}};
  const downloadable=(x:Album)=>["not_downloaded","failed","needs_authorization","partial","cancelled"].includes(x.download_status);
 // 手动导入：解析→预检→入目录→自动下载一步到位，失败原因由后端原样透出。
 // detail 可能是字符串（业务拒绝）或数组（请求体校验失败），两种都要给出可读原因。
  const detailText=(d:unknown)=>{const t=typeof d==="string"?d:Array.isArray(d)&&d.length?String((d[0]as{msg?:string}).msg||"请求参数不合法"):"获取失败";return t.includes("下架")?"该合集已被平台下架，无法导入":t};
 const importAlbum=async(e:FormEvent<HTMLFormElement>)=>{e.preventDefault();const url=link.trim();if(!url)return;if(!/(ximalaya\.com|qingting\.fm|music\.163\.com|163\.cn)/i.test(url)){setMessage("请粘贴完整的合集链接（喜马拉雅 / 蜻蜓FM / 网易云音乐）");return}setImporting(true);setMessage("");try{const response=await fetch("/api/kids/albums/import",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({url})});const data=await response.json();if(!response.ok)throw new Error(detailText(data.detail));setLink("");await load();setMessage(importMessage(data))}catch(e){setMessage(e instanceof Error?e.message:"获取失败")}finally{setImporting(false)}};
 // last_seen 为后端本地时间 ISO 字符串，切片读取避免跨时区换算偏移。
 // 标题只认榜单来源：手动专辑的 last_seen 是导入时间，会把月份标题顶到导入当月。
 const chartStamp=chartAlbums.map(x=>x.last_seen??"").sort().at(-1)??"";
 const stamp=chartStamp||(albums.map(x=>x.last_seen??"").sort().at(-1)?? "");
 const heading=stamp?`${+stamp.slice(0,4)}年${+stamp.slice(5,7)}月精选`:"本月精选";
 const updated=stamp&&`更新于 ${+stamp.slice(5,7)}月${+stamp.slice(8,10)}日 ${stamp.slice(11,16)}`;
 // 专辑卡片在榜单 / 手动两个 tab 间复用，行为（下载、重试、曲目管理）完全一致。
  const hasPaidOrUnknown=albums.some(x=>x.sale_type===1||x.sale_type==null);
const doneState=(x:Album)=>["done","partial"].includes(x.download_status);
   const evidenceLabel=(t:string)=>t.includes("精确年龄段")?"平台明确标注适合 0–1 岁哄睡":t.includes("低龄推断")?"榜单精选，平台标注低龄 0–2/0–3 岁内容":/标注s?0[-–]1s?岁/.test(t)?"榜单精选，平台标注 0–1 岁":t.includes("婴幼儿向哄睡")?"哄睡频道榜单精选，适合 0–1 岁哄睡":t.includes("内容属性")?"平台无月龄标注，按内容属性判断适合 0–1 岁":t.includes("年龄筛选")?"平台按月龄目录筛选，适合 0–1 岁":t;
  const queueClick=async(x:Album)=>{try{await queue(x.id)}catch(e){setMessage(e instanceof Error?e.message:"入队失败")}};
  const cancelClick=async(x:Album)=>{try{await cancel(x.id)}catch(e){setMessage(e instanceof Error?e.message:"取消失败")}};  const albumCard=(x:Album)=>{const downloadableState=["not_downloaded","failed","needs_authorization","partial","cancelled"].includes(x.download_status);const cancelableState=x.download_status==="queued"||x.download_status==="running";const actionLabel=x.download_status==="not_downloaded"?"下载":x.download_status==="queued"?"排队中":x.download_status==="running"?`下载中 ${x.downloaded_tracks??0}/${x.total_tracks??0}`:x.download_status==="failed"?"重试":x.download_status==="needs_authorization"?"重新下载":x.download_status==="partial"?"补全下载":x.download_status==="cancelled"?"继续下载":"获取";return<article key={x.id} className={x.download_status==="unavailable"?"offline":""}><div><b>{x.platform}</b><a href={x.url} target="_blank" rel="noreferrer">{x.title}{x.sale_type===0&&hasPaidOrUnknown&&<span className="badge free">免费</span>}{x.sale_type===1&&<span className="badge vip">会员畅听</span>}{x.sale_type==null&&<span className="badge unknown">{x.platform.startsWith("网易云")?"逐曲判定免费与会员":"付费未知"}</span>}{doneState(x)&&trackBadgeLabel(x)&&<span className="badge tracks">{trackBadgeLabel(x)}{sizeBadge(x)?" · "+sizeBadge(x):""}</span>}</a><small>{x.source==="manual"?"自己挑选加入，不受榜单年龄筛选":evidenceLabel(x.age_evidence)}{!doneState(x)&&trackBadgeLabel(x)&&<span className="track-count-muted">{trackBadgeLabel(x)}</span>}</small>{x.reason&&x.download_status!=="done"&&<small>{x.reason}</small>}</div><div className="actions">{doneState(x)&&<span className="badge size done-badge" role="status">已下载</span>}{x.download_status==="skipped_paid"&&<span className="badge unknown" role="status">付费跳过</span>}{x.download_status==="unavailable"&&<span className="badge unknown" role="status">已下架</span>}{!["done","partial","skipped_paid","unavailable"].includes(x.download_status)&&<button type="button" disabled={!downloadableState} onClick={()=>queueClick(x)}>{actionLabel}</button>}{cancelableState&&<button type="button" className="secondary" onClick={()=>cancelClick(x)}>取消</button>}{doneState(x)&&<button type="button" className="secondary manage" onClick={()=>setManaging(x)}>曲目管理</button>}</div></article>};
 const messageTone=(t:string)=>t.includes("失败")||t.includes("下架")?"warning":"success";
 const importForm=<form className="import" onSubmit={importAlbum}><input type="text" inputMode="url" aria-label="合集链接" placeholder="粘贴合集链接（喜马拉雅 / 蜻蜓FM / 网易云歌单·专辑）" value={link} onChange={e=>setLink(e.target.value)}/><button type="submit" disabled={importing||!link.trim()}>{importing?"正在导入…":"获取"}</button></form>;
 const headingText=tab==="catalog"?heading:tab==="manual"?"手动添加":"设备歌单";
 const subtitle=tab==="catalog"?"平台公开月度榜单精选，明确年龄依据":tab==="manual"?"自己粘贴链接导入的合集，不做年龄筛选":"按编号把本月已下载的合集交给设备";
  const groupByPlatform=(rows:Album[])=>{const order=["喜马拉雅","蜻蜓FM"];const groups:([string,Album[]])[]=order.map(pl=>[pl,rows.filter(x=>x.platform===pl)] as [string,Album[]]).filter(g=>g[1].length>0);const rest=rows.filter(x=>!order.includes(x.platform));if(rest.length)groups.push(["其他",rest]);return groups};
   const visibleAlbums=filter==="pending"?chartAlbums.filter(downloadable):filter==="done"?chartAlbums.filter(x=>doneState(x)):chartAlbums;
   const filterChip=(value:'all'|'pending'|'done',label:string)=>{const count=value==="all"?chartAlbums.length:value==="pending"?chartAlbums.filter(downloadable).length:chartAlbums.filter(x=>doneState(x)).length;return <button type="button" className="filter-chip" aria-pressed={filter===value} onClick={()=>setFilter(value)}>{label}（{count}）</button>};
  const bulk=(rows:Album[])=>{const n=rows.filter(downloadable).length;const queuedRows=rows.filter(x=>["queued","running"].includes(x.download_status));const remaining=queuedRows.reduce((sum,x)=>sum+Math.max(0,(x.total_tracks??0)-(x.downloaded_tracks??0)),0);return <>{busy&&<p className="message success" role="status">下载中：{queuedRows.length} 个合集，还剩约 {remaining} 首（自动刷新）</p>}{queued!==null&&!busy&&<p className="message success" role="status">已把 {queued} 个合集加入下载队列，后台逐集进行。</p>}{n>0&&<button type="button" className="secondary" disabled={refreshing||busy} onClick={()=>queueAll(rows)}>全部下载（{n} 个合集）</button>}{busy&&<button type="button" className="secondary" onClick={()=>cancelAll(rows)}>停止全部（{queuedRows.length}）</button>}</>;};
  return <main id="main-content"><a className="visually-hidden skip-link" href="#main-content">跳到内容</a><a className="back" href="/">← 返回首页</a><nav className="tabs" aria-label="页面切换"><button type="button" className="tab" aria-current={tab==="catalog"?"page":undefined} onClick={()=>switchTab("catalog")}>本月精选</button><button type="button" className="tab" aria-current={tab==="manual"?"page":undefined} onClick={()=>switchTab("manual")}>手动添加</button><button type="button" className="tab" aria-current={tab==="playlist"?"page":undefined} onClick={()=>switchTab("playlist")}>设备歌单</button></nav><header><div><span>宝宝音频库 · 0–1岁</span><h1>{headingText}</h1><small>{subtitle}</small>{tab==="catalog"&&updated&&<small>{updated}</small>}</div>{tab==="catalog"&&<button className="refresh" disabled={refreshing} onClick={refresh}>{refreshing?"正在获取…":"获取本月榜单"}</button>}</header>
{tab==="catalog"&&<details className="usage-fold"><summary>用法（30 秒）</summary><ol><li>点卡片「下载」（或「全部下载」），后台逐集下载，可随时「取消」</li><li>「设备歌单」勾选合集后「生成歌单」</li><li>音频盒子按编号取歌；重新生成后编号可能变化，请回盒子确认</li></ol><p>快捷键：Alt+1/2/3 切页 · 播放条 空格 播放/暂停、←/→ 切曲 · 候选清单 ↑/↓ 勾选</p></details>}{tab==="playlist"?<DevicePlaylist/>:tab==="manual"?<>{importForm}{message&&<p className={`message ${messageTone(message)}`} role="status">{message}</p>}{bulk(manualAlbums)}{manualAlbums.length===0&&!importing&&<section className="empty"><h2>还没有手动添加的合集</h2><p>在上方粘贴合集链接（喜马拉雅 / 蜻蜓FM / 网易云歌单·专辑）导入，导入后会自动开始下载。</p></section>}<section>{manualAlbums.map(albumCard)}</section>{managing&&<TrackManager album={managing} onClose={()=>setManaging(null)} onChanged={load}/>}</>:<>{!loaded&&<p role="status">正在读取合集列表…</p>}{message&&<p className={`message ${messageTone(message)}`} role="status">{message}</p>}{bulk(chartAlbums)}{showOnboarding&&<div className="onboarding"><ol><li>选合集「下载」（或「全部下载」）</li><li>去「设备歌单」勾选并「生成歌单」</li><li>音频盒子按编号取歌</li></ol><button type="button" className="secondary" onClick={dismissOnboarding}>知道了</button></div>}{chartAlbums.length===0&&loaded&&!refreshing&&<section className="empty"><h2>还没有本月合集</h2><p>点击“获取本月榜单”，从平台公开目录生成列表。</p></section>}<div className="filter-chips" role="group" aria-label="按下载状态筛选">{filterChip("all","全部")}{filterChip("pending","待下载")}{filterChip("done","已下载")}</div><section>{visibleAlbums.length===0?<p className="playlist-empty">这个状态下还没有合集。</p>:groupByPlatform(visibleAlbums).map(([label,rows])=> <div key={label}><p className="card-group-label">{label}</p>{rows.map(albumCard)}</div>)}</section>{managing&&<TrackManager album={managing} onClose={()=>setManaging(null)} onChanged={load}/>}</>}</main>;
}
