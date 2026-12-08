"use client";

import { Suspense, useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { usePathname, useSearchParams } from "next/navigation";
import { apiGet, NOT_FOUND_MSG, Run, statusColor, statusLabel, statusHint, deliveryBadge, parseUsage, usageBrief } from "@/lib/api";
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
  const [taskNames, setTaskNames] = useState<Record<string, string>>({});

  // 任务身份统一「名 + id」双层：列表与详情同一套写法（上一轮 P2-2）
  useEffect(() => {
    apiGet<{ tasks: { id: string; name: string }[] }>("/tasks")
      .then((d) => setTaskNames(Object.fromEntries(d.tasks.map((t) => [t.id, t.name]))))
      .catch(() => {});
  }, []);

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

  if (error) {
    // 404 深链（书签/IM 分享的旧 runId）不能是死胡同：给出口 + 人话（上一轮 P0）
    // 与 api.ts 的 NOT_FOUND_MSG 精确比对，不再正则匹配文案（改一处文案不会断）
    const notFound = error === NOT_FOUND_MSG;
    return (
      <div>
        <p className="muted" style={{ marginBottom: 12 }}>
          <Link href="/runs">← 返回运行记录列表</Link>
        </p>
        {notFound ? (
          <p className="error-text">该运行记录不存在或已被清理。</p>
        ) : (
          <p className="error-text">{error}</p>
        )}
      </div>
    );
  }
  if (!run) return <p className="muted">加载中…</p>;

  return (
    <div>
      <p className="muted" style={{ marginBottom: 12 }}>
        <Link href="/runs">← 返回运行记录列表</Link>
      </p>
      <table style={{ marginBottom: 16 }}>
        <tbody>
          <tr><th>run_id</th><td className="mono">{run.run_id}</td></tr>
          <tr>
            <th>任务</th>
            <td>
              <strong>{taskNames[run.task_id] ? taskDisplayName(taskNames[run.task_id]) : run.task_id}</strong>
              <div className="mono muted truncate" title={run.task_id}>{run.task_id}</div>
            </td>
          </tr>
          <tr>
            <th>状态</th>
            <td>
              <span className="badge" style={{ background: statusColor(run.status) }}
                title={statusHint(run.status)}>
                {statusLabel(run.status)}
              </span>
              {run.missed_schedule_at && (
                <span className="muted" title={`漏执行补记：到点没跑，事后补一条记录；不自动补跑，可手动触发（原始时间 ${run.missed_schedule_at}）`}>（漏执行补记：{fmtTime(run.missed_schedule_at)}）</span>
              )}
            </td>
          </tr>
          <tr><th>触发</th><td>{run.trigger === "manual" ? "手动" : "定时"}</td></tr>
          <tr>
            <th>计划 / 开始 / 结束</th>
            <td className="muted">
              <span title={run.scheduled_at || undefined}>{fmtTime(run.scheduled_at)}</span> /{" "}
              <span title={run.started_at || undefined}>{fmtTime(run.started_at)}</span> /{" "}
              <span title={run.finished_at || undefined}>{fmtTime(run.finished_at)}</span>
            </td>
          </tr>
          <tr><th>耗时 / 退出码</th>
            <td>
              {run.duration_ms != null ? `${(run.duration_ms / 1000).toFixed(1)}s` : "-"} /{" "}
              <span className="mono">{run.exit_code ?? "-"}</span>
              <span className="muted">（退出码 0 只代表进程正常退出，不代表业务投递成功）</span>
            </td></tr>
          {(() => {
            const u = parseUsage(run.usage);
            if (!u) return null;
            const k = (n?: number) => (n == null ? "-" : n.toLocaleString());
            return (
              <tr><th>Token 用量</th>
                <td className="mono">
                  {u.model && <span className="muted">{u.model}　</span>}
                  in {k(u.input_tokens)} ／ out {k(u.output_tokens)}
                  {u.cache_read_tokens ? <> ／ cache {k(u.cache_read_tokens)}</> : null}
                  ／ <strong>计 {k(u.total_tokens)}</strong>
                  {u.duration_ms ? <span className="muted">（pi 推理 {(u.duration_ms / 1000).toFixed(1)}s）</span> : null}
                </td></tr>
            );
          })()}
          <tr>
            <th>推送</th>
            <td>
              {(() => {
                const b = deliveryBadge(run.delivery_status);
                return b ? (
                  <span className="badge" style={{ background: b.color }} title={b.hint}>{b.label}</span>
                ) : <span className="muted">无推送动作</span>;
              })()}
            </td>
          </tr>
        </tbody>
      </table>

      <h3>stdout {isRunning
        ? <span className="muted">（运行中，3s 自动刷新）</span>
        : <span className="muted">（该运行已结束，页面不再刷新）</span>}</h3>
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
      // 日期过滤走后端 from/to（上一轮 P2：前端 startsWith 兜底在数据超 100 条时会静默漏结果）
      if (date) {
        params.set("from", `${date}T00:00:00`);
        params.set("to", `${date}T23:59:59`);
      }
      const data = await apiGet<{ runs: Run[] }>(`/runs?${params}`);
      setRuns(data.runs);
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
          {/* 名 + id：同名任务靠 id 消歧义，与任务表/时间轴「名+id」口径一致（第 5 轮 P3） */}
          {tasks.map((t) => (
            <option key={t.id} value={t.id}>{taskDisplayName(t.name)}（{t.id}）</option>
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
      {/* 9 列表窄屏兜底：外层横向滚动容器（时间列 nowrap 后容器不再兜底会撑破布局） */}
      <div className="table-wrap">
      <table>
        <thead>
          <tr>
            <th>run_id</th><th>任务</th><th>状态</th><th>推送</th><th>触发</th>
            <th>计划时间</th><th>开始</th><th>结束</th><th>耗时</th><th>退出码</th><th>Token</th>
          </tr>
        </thead>
        <tbody>
          {runs.map((r) => (
            <tr key={r.run_id}>
              <td><Link href={`/runs?runId=${encodeURIComponent(r.run_id)}`} className="mono">{r.run_id}</Link></td>
              <td>
                <strong>{tasks.find((t) => t.id === r.task_id)
                  ? taskDisplayName(tasks.find((t) => t.id === r.task_id)!.name)
                  : r.task_id}</strong>
                <div className="mono muted truncate" title={r.task_id}>{r.task_id}</div>
              </td>
              <td>
                <span
                  className="badge"
                  style={{ background: statusColor(r.status) }}
                  title={`${statusLabel(r.status)}：${statusHint(r.status)}${r.missed_schedule_at ? `\n漏执行补记：${r.missed_schedule_at}（到点没跑，不自动补跑，可手动触发）` : ""}`}
                >
                  {statusLabel(r.status)}
                </span>
                {r.missed_schedule_at && (
                  // 漏执行形状编码，与任务列表一致（不占紫色文字位）
                  <span title={`漏执行补记：${r.missed_schedule_at}`}
                    style={{ display: "inline-block", width: 8, height: 8, marginLeft: 5,
                             border: "2px dashed #6d28d9", borderRadius: "50%", verticalAlign: "middle" }} />
                )}
              </td>
              <td>
                {(() => {
                  const b = deliveryBadge(r.delivery_status);
                  return b ? (
                    <span className="badge" style={{ background: b.color }} title={b.hint}>{b.label}</span>
                  ) : <span className="muted">-</span>;
                })()}
              </td>
              <td>{r.trigger === "manual" ? "手动" : "定时"}</td>
              <td className="muted" title={r.scheduled_at || undefined}>{fmtTime(r.scheduled_at)}</td>
              <td className="muted" title={r.started_at || undefined}>{fmtTime(r.started_at)}</td>
              <td className="muted" title={r.finished_at || undefined}>{fmtTime(r.finished_at)}</td>
              <td className="muted">{r.duration_ms != null ? `${(r.duration_ms / 1000).toFixed(1)}s` : "-"}</td>
              <td className="mono">{r.exit_code ?? "-"}</td>
              <td className="mono muted" title="52 worker pi token 用量（in / out / 总计 / pi 耗时）">{usageBrief(r.usage) ?? "-"}</td>
            </tr>
          ))}
          {runs.length === 0 && (
            <tr><td colSpan={11} className="muted">
              暂无运行记录
              {!taskId && !status && !date && (
                <span>——任务启用后定时触发会自动产生记录，也可以到 <Link href="/">任务页</Link> 手动执行一次</span>
              )}
              {(taskId || status || date) && <span>（当前筛选条件下无结果，可清除筛选）</span>}
            </td></tr>
          )}
        </tbody>
      </table>
      </div>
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
