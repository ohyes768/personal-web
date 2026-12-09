"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { API, apiGet, apiSend, statusColor, statusLabel, usageBrief } from "@/lib/api";
import { fmtTime } from "@/lib/time";
import { taskDisplayName } from "@/lib/name";

interface QueueItem {
  run_id: string;
  task_id: string;
  claimed_at: string | null;
  deadline: string | null;
  status: string;
  started_at: string | null;
  scheduled_at: string | null;
  name: string | null;
  source: string | null;
  external_id: string | null;
  label: string | null;
}

interface HistoryEntry {
  run: {
    run_id: string;
    task_id: string;
    status: string;
    trigger: string;
    started_at: string | null;
    finished_at: string | null;
    duration_ms: number | null;
    log_path: string | null;
    usage?: string | null;
  };
  origin: { run_id: string; status: string; finished_at: string | null } | null;
}

interface QueueView {
  items: QueueItem[];
  history: HistoryEntry[];
  stats: { queued: number; running: number; history: number; success: number };
}

function minutesLeft(deadline: string | null): number | null {
  if (!deadline) return null;
  return Math.round((new Date(deadline).getTime() - Date.now()) / 60000);
}

/** 52 队列页：fallback 转投队列可查可管（队列区 + 历史区 + 统计条）。 */
export default function Worker52Page() {
  const [data, setData] = useState<QueueView | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState("");
  const [openArtifact, setOpenArtifact] = useState<{ run: string; name: string; content: string } | null>(null);
  const [artifactNames, setArtifactNames] = useState<Record<string, string[]>>({});
  const [tab, setTab] = useState<"queue" | "history">("queue");

  const load = useCallback(async () => {
    try {
      setData(await apiGet<QueueView>("/worker-queue"));
      setError("");
    } catch (e) {
      setError(String(e));
    }
  }, []);

  useEffect(() => {
    load();
    const t = setInterval(load, 15000);
    return () => clearInterval(t);
  }, [load]);

  // 历史区终态 run 的产物清单按需懒加载
  useEffect(() => {
    if (!data) return;
    for (const h of data.history) {
      const rid = h.run.run_id;
      if (artifactNames[rid] !== undefined) continue;
      apiGet<{ artifacts: { name: string }[] }>(`/worker-queue/runs/${rid}/artifacts`)
        .then((d) => setArtifactNames((m) => ({ ...m, [rid]: d.artifacts.map((a) => a.name) })))
        .catch(() => setArtifactNames((m) => ({ ...m, [rid]: [] })));
    }
  }, [data]); // eslint-disable-line react-hooks/exhaustive-deps

  const act = async (runId: string, action: "requeue" | "abandon") => {
    setBusy(runId + action);
    try {
      await apiSend("POST", `/worker-queue/${runId}/${action}`);
      await load();
    } catch (e) {
      // 失败必须有可见反馈（例如对 success run 重投会被后端 404 拒绝）
      setError(String(e));
    } finally {
      setBusy("");
    }
  };

  const openArtifactView = async (runId: string, name: string) => {
    const d = await apiGet<{ content: string }>(`/worker-queue/runs/${runId}/artifacts/${encodeURIComponent(name)}`);
    setOpenArtifact({ run: runId, name, content: d.content });
  };

  if (error) return <p className="error-text">{error}</p>;
  if (!data) return <p className="muted">加载中…</p>;

  const { items, history, stats } = data;

  return (
    <div>
      {/* 统计条 */}
      <p className="muted" style={{ marginTop: 0 }}>
        排队 <strong>{stats.queued}</strong> ／ 执行中 <strong>{stats.running}</strong> ／{" "}
        转投历史 <strong>{stats.history}</strong> ／ 其中成功 <strong>{stats.success}</strong>
        <span className="muted">（每 15 秒自动刷新）</span>
      </p>

      {/* tabs */}
      <div style={{ display: "flex", gap: 8, borderBottom: "1px solid #e2e5ea", marginBottom: 12 }}>
        {(
          [
            ["queue", `队列（${items.length}）`],
            ["history", `转投历史（${history.length}）`],
          ] as const
        ).map(([key, label]) => (
          <button
            key={key}
            onClick={() => setTab(key)}
            style={{
              border: "none",
              background: "none",
              padding: "6px 4px",
              marginBottom: -1,
              borderBottom: tab === key ? "2px solid #1a66d6" : "2px solid transparent",
              fontWeight: tab === key ? 600 : 400,
              color: tab === key ? "#1a66d6" : "inherit",
              cursor: "pointer",
            }}
          >
            {label}
          </button>
        ))}
      </div>

      {tab === "queue" && (
        <>
          {items.length === 0 ? (
            <p className="muted">队列为空——hermes 限流失败的任务会出现在这里等 52 领取。</p>
          ) : (
            <table>
              <thead>
                <tr>
                  <th>任务 / run</th><th>状态</th><th>等待 / 剩余</th><th>操作</th>
                </tr>
              </thead>
              <tbody>
                {items.map((it) => {
                  // deadline 只在领取后才按 timeout 重算有意义；queued 态是入队占位值，
                  // 不参与倒计时/超时判定（否则未领取就误报「已超时待回收」）
                  const left = it.claimed_at ? minutesLeft(it.deadline) : null;
                  const risk = left != null && left <= 0 ? "已超时待回收" : left != null && left < 10 ? `剩 ${left} 分钟` : null;
                  return (
                    <tr key={it.run_id}>
                      <td>
                        <strong>{it.name ? taskDisplayName(it.name) : it.task_id}</strong>
                        {it.source ? (
                          <span className="badge" title={`来源 ${it.source}${it.external_id ? ` · ${it.external_id}` : ""}`}>
                            {it.source === "dividend" ? "dividend" : it.source}
                          </span>
                        ) : null}
                        {it.label ? <div className="muted">{it.label}</div> : null}
                        <div className="mono muted truncate" title={it.run_id}>{it.run_id}</div>
                      </td>
                      <td>
                        <span className="badge" style={{ background: statusColor(it.status) }}>
                          {it.status === "queued" ? "待领取" : statusLabel(it.status)}
                        </span>
                        {risk && <span className="error-text"> {risk}</span>}
                      </td>
                      <td className="muted">
                        {it.claimed_at
                          ? <>领取于 {fmtTime(it.claimed_at)}</>
                          : <>入队于 {fmtTime(it.scheduled_at)}</>}
                        {left != null && left > 0 && <div>截止剩 {left} 分钟</div>}
                      </td>
                      <td>
                        <button disabled={busy === it.run_id + "requeue"} onClick={() => act(it.run_id, "requeue")}>重投</button>{" "}
                        <button disabled={busy === it.run_id + "abandon"} onClick={() => act(it.run_id, "abandon")}>放弃</button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </>
      )}

      {tab === "history" && (
        <>
          {history.length === 0 ? (
            <p className="muted">还没有转投记录。</p>
          ) : (
            <table>
              <thead>
                <tr><th>任务 / run</th><th>链路</th><th>时间 / 耗时</th><th>Token</th><th>产物</th></tr>
              </thead>
              <tbody>
                {history.map((h) => (
                  <tr key={h.run.run_id}>
                    <td>
                      <strong>{taskDisplayName(h.run.task_id)}</strong>
                      <div className="mono muted truncate" title={h.run.run_id}>{h.run.run_id}</div>
                    </td>
                    <td>
                      {h.origin && (
                        <span className="muted">
                          hermes(
                          <Link href={`/runs?runId=${h.origin.run_id}`} className="muted">
                            {statusLabel(h.origin.status)}
                          </Link>
                          ) →{" "}
                        </span>
                      )}
                      <span className="badge" style={{ background: statusColor(h.run.status) }}>
                        52 {statusLabel(h.run.status)}
                      </span>
                      <div className="muted">
                        <Link href={`/runs?runId=${h.run.run_id}`}>详情</Link>
                      </div>
                    </td>
                    <td className="muted">
                      {fmtTime(h.run.finished_at)}
                      <div>{h.run.duration_ms != null ? `${(h.run.duration_ms / 1000).toFixed(1)}s` : "-"}</div>
                    </td>
                    <td className="mono muted" title="52 pi token 用量（输入 / 输出 / 总计）">
                      {usageBrief(h.run.usage) ?? "-"}
                    </td>
                    <td>
                      {(artifactNames[h.run.run_id] || []).length === 0
                        ? <span className="muted">-</span>
                        : (artifactNames[h.run.run_id] || []).map((n) => (
                            <button key={n} onClick={() => openArtifactView(h.run.run_id, n)}>{n}</button>
                          ))}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}

          {/* 产物查看 */}
          {openArtifact && (
            <div style={{ marginTop: 16 }}>
              <h2 style={{ fontSize: "1.05rem" }}>
                产物：{openArtifact.name}
                <span className="mono muted">（{openArtifact.run}）</span>
              </h2>
              <pre className="mono" style={{ whiteSpace: "pre-wrap", background: "#f6f7f9", padding: 12, borderRadius: 6 }}>
                {openArtifact.content}
              </pre>
              <button onClick={() => setOpenArtifact(null)}>收起</button>
            </div>
          )}
        </>
      )}
    </div>
  );
}
