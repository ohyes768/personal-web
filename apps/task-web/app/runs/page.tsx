"use client";

import { Suspense, useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { usePathname, useSearchParams } from "next/navigation";
import { apiGet, Run, statusColor, statusLabel } from "@/lib/api";
import { fmtTime } from "@/lib/time";
import { taskDisplayName } from "@/lib/name";

interface RunDetail extends Run {
  log_path: string | null;
}

const STATUS_OPTIONS = ["", "waiting", "running", "success", "failed", "timeout", "interrupted", "skipped"];

/** 单条运行详情：?runId=<run_id>（排期日历/列表点进来） */
function RunDetailClient({ runId }: { runId: string }) {
  const [run, setRun] = useState<RunDetail | null>(null);
  const [stdout, setStdout] = useState("");
  const [stderr, setStderr] = useState("");
  const [error, setError] = useState("");

  const load = useCallback(async () => {
    try {
      const r = await apiGet<RunDetail>(`/runs/${runId}`);
      setRun(r);
      const logs = await apiGet<{ stdout: string; stderr: string }>(
        `/runs/${runId}/logs`
      );
      setStdout(logs.stdout);
      setStderr(logs.stderr);
      setError("");
    } catch (e) {
      setError(String(e));
    }
  }, [runId]);

  // 初始加载一次；只有运行中/等待中的 run 才继续 3s 轮询，终态停止
  useEffect(() => {
    load();
  }, [load]);

  const isRunning = run?.status === "running" || run?.status === "waiting";

  useEffect(() => {
    if (!isRunning) return;
    const t = setInterval(load, 3000);
    return () => clearInterval(t);
  }, [isRunning, load]);

  if (error) return <p className="error-text">{error}</p>;
  if (!run) return <p className="muted">加载中…</p>;

  return (
    <div>
      <p className="muted" style={{ marginBottom: 12 }}>
        <Link href="/runs">← 返回运行记录列表</Link>
      </p>
      <table style={{ marginBottom: 16 }}>
        <tbody>
          <tr><th>run_id</th><td className="mono">{run.run_id}</td></tr>
          <tr><th>任务</th><td className="mono">{run.task_id}</td></tr>
          <tr>
            <th>状态</th>
            <td>
              <span className="badge" style={{ background: statusColor(run.status) }}>
                {statusLabel(run.status)}
              </span>
              {run.missed_schedule_at && (
                <span className="muted"> （漏执行：{run.missed_schedule_at}）</span>
              )}
            </td>
          </tr>
          <tr><th>触发</th><td>{run.trigger === "manual" ? "手动" : "定时"}</td></tr>
          <tr><th>计划 / 开始 / 结束</th>
            <td className="muted">{run.scheduled_at || "-"} / {run.started_at || "-"} / {run.finished_at || "-"}</td></tr>
          <tr><th>耗时 / 退出码</th>
            <td>
              {run.duration_ms != null ? `${(run.duration_ms / 1000).toFixed(1)}s` : "-"} /{" "}
              <span className="mono">{run.exit_code ?? "-"}</span>
              <span className="muted">（退出码 0 只代表进程正常退出，不代表业务投递成功）</span>
            </td></tr>
        </tbody>
      </table>

      <h3>stdout {isRunning && <span className="muted">（运行中，3s 自动刷新）</span>}</h3>
      <pre className="log-box">{stdout || "（无输出）"}</pre>

      <h3>stderr</h3>
      <pre className="log-box">{stderr || "（无输出）"}</pre>
    </div>
  );
}

/** 运行记录列表：?task_id=<id>（任务列表「记录」入口）/ ?status= / 日期过滤 */
function RunsListClient({ initialTaskId }: { initialTaskId: string }) {
  const [taskId, setTaskId] = useState(initialTaskId);
  const [status, setStatus] = useState("");
  const [date, setDate] = useState("");
  const [runs, setRuns] = useState<Run[]>([]);
  const [tasks, setTasks] = useState<{ id: string; name: string }[]>([]);
  const [error, setError] = useState("");

  const load = useCallback(async () => {
    try {
      const params = new URLSearchParams();
      if (taskId) params.set("task_id", taskId);
      if (status) params.set("status", status);
      const data = await apiGet<{ runs: Run[] }>(`/runs?${params}`);
      // 计划时间倒序 + 可选按日期前缀过滤（后端不支持日期参数时兜底）
      const filtered = date
        ? data.runs.filter((r) => (r.scheduled_at || r.started_at || "").startsWith(date))
        : data.runs;
      filtered.sort((a, b) =>
        (b.scheduled_at || b.started_at || "").localeCompare(a.scheduled_at || a.started_at || ""));
      setRuns(filtered);
      setError("");
    } catch (e) {
      setError(String(e));
    }
  }, [taskId, status, date]);

  useEffect(() => {
    load();
    const t = setInterval(load, 5000);
    return () => clearInterval(t);
  }, [load]);

  // 任务下拉：避免手填 task_id（识别优先于回忆）
  useEffect(() => {
    apiGet<{ tasks: { id: string; name: string }[] }>("/tasks")
      .then((d) => setTasks(d.tasks))
      .catch(() => {});
  }, []);

  return (
    <div>
      <div className="filters">
        <select value={taskId} onChange={(e) => setTaskId(e.target.value)} title="选择任务">
          <option value="">全部任务</option>
          {tasks.map((t) => (
            <option key={t.id} value={t.id}>{taskDisplayName(t.name)}</option>
          ))}
        </select>
        <select value={status} onChange={(e) => setStatus(e.target.value)}>
          {STATUS_OPTIONS.map((s) => (
            <option key={s} value={s}>{s ? statusLabel(s) : "全部状态"}</option>
          ))}
        </select>
        <input type="date" value={date} onChange={(e) => setDate(e.target.value)} title="按计划日期过滤" />
        {date && <button className="btn" onClick={() => setDate("")}>清除日期</button>}
        <span className="muted">共 {runs.length} 条</span>
      </div>
      {error && <p className="error-text">{error}</p>}
      <table>
        <thead>
          <tr>
            <th>run_id</th><th>任务</th><th>状态</th><th>触发</th>
            <th>计划时间</th><th>开始</th><th>结束</th><th>耗时</th><th>退出码</th>
          </tr>
        </thead>
        <tbody>
          {runs.map((r) => (
            <tr key={r.run_id}>
              <td><Link href={`/runs?runId=${encodeURIComponent(r.run_id)}`} className="mono">{r.run_id}</Link></td>
              <td className="mono">{r.task_id}</td>
              <td>
                <span
                  className="badge"
                  style={{ background: statusColor(r.status) }}
                  title={r.missed_schedule_at ? `漏执行：${r.missed_schedule_at}` : undefined}
                >
                  {statusLabel(r.status)}
                </span>
                {r.missed_schedule_at && <span style={{ color: "#7c3aed", fontSize: 11, marginLeft: 4 }}>漏</span>}
              </td>
              <td>{r.trigger === "manual" ? "手动" : "定时"}</td>
              <td className="muted" title={r.scheduled_at || undefined}>{fmtTime(r.scheduled_at)}</td>
              <td className="muted" title={r.started_at || undefined}>{fmtTime(r.started_at)}</td>
              <td className="muted" title={r.finished_at || undefined}>{fmtTime(r.finished_at)}</td>
              <td className="muted">{r.duration_ms != null ? `${(r.duration_ms / 1000).toFixed(1)}s` : "-"}</td>
              <td className="mono">{r.exit_code ?? "-"}</td>
            </tr>
          ))}
          {runs.length === 0 && (
            <tr><td colSpan={9} className="muted">暂无运行记录</td></tr>
          )}
        </tbody>
      </table>
    </div>
  );
}

function RunsPageInner() {
  const sp = useSearchParams();
  const pathname = usePathname();
  // 静态化后详情页既支持 query 式 /runs?runId=xxx，也兼容早期路径式
  // /runs/xxx（nginx 内部 rewrite 到 runs.html?runId=xxx，但浏览器地址栏
  // 仍是路径、useSearchParams 读不到，故从 pathname 末段兜底解析）。
  const pathRunId = (() => {
    const m = pathname.match(/\/runs\/([^/]+)\/?$/);
    return m ? decodeURIComponent(m[1]) : "";
  })();
  const runId = sp.get("runId") || pathRunId;
  const taskId = sp.get("task_id") || "";
  return runId
    ? <RunDetailClient runId={runId} />
    : <RunsListClient initialTaskId={taskId} />;
}

export default function Page() {
  return (
    <Suspense fallback={<p className="muted">加载中…</p>}>
      <RunsPageInner />
    </Suspense>
  );
}
