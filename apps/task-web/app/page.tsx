"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { apiGet, apiSend, statusColor, statusLabel, statusHint, ProfileInfo, TaskView } from "@/lib/api";
import { fmtTime } from "@/lib/time";
import { taskDisplayName } from "@/lib/name";

// 输出徽标底色均满足白字 WCAG AA 4.5:1（上一轮实测 3.3–4.2:1）
const TARGET_LABELS: Record<string, { label: string; color: string }> = {
  dingtalk: { label: "钉钉", color: "#1d4ed8" },
  wechat: { label: "微信", color: "#15803d" },
  rss: { label: "RSS", color: "#c2410c" },
  web: { label: "Web", color: "#0f766e" },
};

const GROUP_TABS: { key: "script" | "ai"; label: string }[] = [
  { key: "script", label: "脚本任务" },
  { key: "ai", label: "AI 任务" },
];

/** cron 粗校验：5 个空白分隔的字段（精确校验由后端负责，这里挡住手滑） */
const CRON_RE = /^(\S+\s+){4}\S+$/;

export default function TasksPage() {
  const router = useRouter();
  const [tasks, setTasks] = useState<TaskView[]>([]);
  const [profiles, setProfiles] = useState<ProfileInfo[]>([]);
  const [error, setError] = useState("");
  const [pwdTarget, setPwdTarget] = useState<TaskView | null>(null);
  const [groupTab, setGroupTab] = useState<"script" | "ai">("script");
  const [lastRefresh, setLastRefresh] = useState<Date | null>(null);
  const [query, setQuery] = useState("");
  const [onlyEnabled, setOnlyEnabled] = useState(false);
  const [runInFlight, setRunInFlight] = useState(false);
  const [confirmEnable, setConfirmEnable] = useState<TaskView | null>(null);
  const [pwdError, setPwdError] = useState("");

  const load = useCallback(async () => {
    try {
      const data = await apiGet<{ tasks: TaskView[] }>("/tasks");
      setTasks(data.tasks);
      setLastRefresh(new Date());
      setError("");
    } catch (e) {
      setError(String(e));
    }
  }, []);

  useEffect(() => {
    load();
    apiGet<{ profiles: ProfileInfo[] }>("/profiles")
      .then((d) => setProfiles(d.profiles))
      .catch(() => {});
    const t = setInterval(load, 5000);
    return () => clearInterval(t);
  }, [load]);

  // 暂停始终安全直接执行；启用会重新武装真实外发推送，走一步确认（不要求密码）
  function toggleEnabled(t: TaskView) {
    if (!t.enabled) {
      setConfirmEnable(t);
      return;
    }
    doToggle(t);
  }

  async function doToggle(t: TaskView) {
    try {
      await apiSend("PUT", `/tasks/${t.id}/schedule`, { enabled: !t.enabled });
      load();
    } catch (e) {
      setError(String(e));
    }
  }

  function confirmEnableClick() {
    if (!confirmEnable) return;
    const t = confirmEnable;
    setConfirmEnable(null);
    doToggle(t);
  }

  async function manualRun(password: string, channel: string) {
    if (!pwdTarget || runInFlight) return;
    setRunInFlight(true);
    try {
      const data = await apiSend<{ run_id: string }>("POST", `/tasks/${pwdTarget.id}/run`, { password, channel });
      setPwdTarget(null);
      setPwdError("");
      setError("");
      // 立即执行后直接跳转该次运行详情（最高风险动作必须有可见回执，而不是干等 5s 轮询）
      // router.push 而非 window.location：basePath /tasks 只有 router 感知，
      // 手写绝对路径会跳到 /runs → nginx 404
      if (data?.run_id) {
        void router.push(`/runs?runId=${encodeURIComponent(data.run_id)}`);
        return;
      }
      setTimeout(load, 500);
    } catch (e) {
      // 失败提示必须显示在弹窗内部：页面顶部的 .error-text 会被 fixed 的
      // dialog-backdrop 盖住，用户会看不见「到底发没发出去」（第 5 轮 P1）
      setPwdError(String(e));
      setError("");
    } finally {
      setRunInFlight(false);
    }
  }

  // 「涉及 Skill / 生效 Profile」列只在 AI 任务 tab 下出现（脚本任务没有这两个概念，避免整列都是「-」）
  const showAiCols = groupTab === "ai";
  const stale = lastRefresh != null && Date.now() - lastRefresh.getTime() > 15000;

  // 首屏状态汇总：值班人打开页面的第一问是「今天坏了吗 / 启用率」，一行回答，异常非零才着色
  const todayStr = new Date().toISOString().slice(0, 10);
  const enabledCount = tasks.filter((t) => t.enabled).length;
  const todayRuns = tasks.filter((t) => t.last_run?.started_at?.startsWith(todayStr));
  const todayFailed = todayRuns.filter((t) =>
    ["failed", "timeout", "interrupted"].includes(t.last_run!.status)).length;
  const todayRunning = tasks.filter((t) => t.active_run).length;
  const todayMissed = tasks.filter(
    (t) => t.last_run?.missed_schedule_at?.startsWith(todayStr)).length;

  // 按下次执行时间升序：第一行就是马上要执行的任务；已禁用（无下次时间）沉底
  const groupSorted = tasks
    .filter((t) => t.group === groupTab)
    .sort((a, b) => {
      const ka = a.enabled && a.next_fire_time ? a.next_fire_time : "9999";
      const kb = b.enabled && b.next_fire_time ? b.next_fire_time : "9999";
      return ka < kb ? -1 : ka > kb ? 1 : 0;
    });
  // 「即将执行」基于全组排序（不受过滤影响），过滤只裁剪显示行
  const nextUpId = groupSorted[0]?.enabled ? groupSorted[0].id : null;
  const q = query.trim().toLowerCase();
  // 快筛：全启用过渡期在 36 行里找「哪些已启用」要肉眼扫启停列（第 5 轮 P2）
  const groupTasks = groupSorted.filter((t) =>
    (onlyEnabled ? t.enabled : true) &&
    (!q ||
      t.name.toLowerCase().includes(q) ||
      t.id.toLowerCase().includes(q) ||
      (t.description || "").toLowerCase().includes(q)));

  function onTabKey(e: React.KeyboardEvent) {
    // 真 tab 语义：←/→ 在两个分组间切换（上一轮 P3：role=tablist 但没有 tab 行为）
    if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
    e.preventDefault();
    const i = GROUP_TABS.findIndex((g) => g.key === groupTab);
    const n = GROUP_TABS.length;
    setGroupTab(GROUP_TABS[(i + (e.key === "ArrowRight" ? 1 : n - 1)) % n].key);
  }

  return (
    <div>
      {/* 两行核心语义已在下方常驻状态说明行里，这里只留增量：「中断」的构成 + Profile 切换机制 */}
      <details className="notice">
        <summary>更多说明</summary>
        <div style={{ marginTop: 6 }}>
          「中断」含漏执行补记。
          AI 任务的「生效 Profile」可在页面直接切换：执行时一并换掉凭证 env_file、HERMES_PROFILE
          与 jobs.json 来源，设置存库（不写 tasks.yaml，重新登记不会冲掉）。
        </div>
      </details>
      {error && <p className="error-text">{error}</p>}
      {tasks.length > 0 && (
        <div className="status-line" role="status">
          <span className="item neutral">启用 <b>{enabledCount}</b>/{tasks.length}</span>
          <span className="item neutral">今日执行 <b>{todayRuns.length}</b></span>
          {/* 绿=被监测且无异常；异常=红；0 启用时无人可监测，整项（点+字）转中性灰，不给虚假安心 */}
          <span className={`item${todayFailed > 0 ? " alert" : enabledCount > 0 ? " ok" : " neutral"}`}>
            <i className="dot" style={{ background: todayFailed > 0 ? "#dc2626" : enabledCount > 0 ? "#16a34a" : "#9ca3af" }} />
            今日异常 <b>{todayFailed}</b>
          </span>
          {todayRunning > 0 && (
            <span className="item neutral">运行中 <b>{todayRunning}</b></span>
          )}
          {todayMissed > 0 && (
            <span className="item alert">漏执行 <b>{todayMissed}</b></span>
          )}
        </div>
      )}
      <div className="filters" role="tablist" aria-label="任务分组" onKeyDown={onTabKey}>
        {GROUP_TABS.map((g) => (
          <button
            key={g.key}
            id={`tab-${g.key}`}
            role="tab"
            aria-selected={groupTab === g.key}
            aria-controls="tasks-table"
            tabIndex={groupTab === g.key ? 0 : -1}
            className={`btn${groupTab === g.key ? " tab-active" : ""}`}
            onClick={() => setGroupTab(g.key)}
          >
            {g.label}
            <span className="muted" style={{ marginLeft: 6 }}>
              {tasks.filter((t) => t.group === g.key).length}
            </span>
          </button>
        ))}
        <input
          placeholder="过滤任务名 / ID"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          title="按任务名或 ID 实时过滤（纯前端，不请求服务器）"
        />
        <label className="muted" style={{ display: "inline-flex", alignItems: "center", gap: 4, fontSize: 13 }}>
          <input
            type="checkbox"
            checked={onlyEnabled}
            onChange={(e) => setOnlyEnabled(e.target.checked)}
            style={{ accentColor: "#2563eb" }}
          />
          只看启用
        </label>
        <span className={`refresh-chip${stale ? " stale" : ""}`} title="每 5 秒自动刷新">
          {lastRefresh ? `上次刷新 ${fmtTime(lastRefresh.toISOString())} · 自动` : "加载中…"}
        </span>
      </div>
      {tasks.length > 0 && (
        // 最关键的运维语义常驻一行（上一轮 P2：藏在默认折叠的 details 里没人会点开）；
        // 0 启用时同一行补上「下一步」（上轮 #8：两行 preamble 合并成一行）
        <p className="muted" style={{ fontSize: 12, marginTop: -6, marginBottom: 10 }}>
          状态说明：退出码 0 ≠ 投递成功 · 漏执行不自动补跑（可手动触发）
          {enabledCount === 0 && " · 0 启用：先点某行的「启用」按计划执行，或「立即执行」试跑（会产生一次真实外发）"}
        </p>
      )}
      {/* AI tab 8 列（含 nowrap 时间列）窄窗口下横向滚动兜底，与 runs 页同款（第 5 轮 P2） */}
      <div className="table-wrap">
      <table id="tasks-table" role="tabpanel" aria-label="任务列表">
        <thead>
          <tr>
            <th>任务</th><th>输出</th>
            {showAiCols && <th>Skill / Profile</th>}
            <th>cron（可编辑）</th><th>启停</th>
            <th>上次执行</th><th>下次计划</th><th>操作</th>
          </tr>
        </thead>
        <tbody>
          {groupTasks.length === 0 && (
            <tr><td colSpan={8} className="muted">
              {q ? `没有匹配「${query}」的任务` : "当前分组没有已启用的任务"}
              <button className="btn btn-mini" onClick={() => { setQuery(""); setOnlyEnabled(false); }}>清除过滤</button>
            </td></tr>
          )}
          {groupTasks.map((t) => {
            const missed = t.last_run?.missed_schedule_at;
            const isNextUp = t.id === nextUpId;
            return (
              <tr key={t.id} className={isNextUp ? "row-next-up" : undefined}>
                <td>
                  <strong title={t.description}>{taskDisplayName(t.name)}</strong>
                  {isNextUp && (
                    <span className="badge" style={{ background: "#c2410c", marginLeft: 6, verticalAlign: "middle" }}
                      title="这是下一个即将执行的任务">
                      即将执行
                    </span>
                  )}
                  <div className="mono muted truncate" title={t.id}>
                    {t.id}
                  </div>
                </td>
                <td>
                  {(t.targets || []).map((x) => (
                    <span key={x} className="badge" style={{
                      background: TARGET_LABELS[x]?.color ?? "#6b7280", marginRight: 4,
                    }}>
                      {TARGET_LABELS[x]?.label ?? x}
                    </span>
                  ))}
                  {(t.targets || []).length === 0 && (
                    <span className="muted" style={{ fontSize: 12 }}>无</span>
                  )}
                </td>
                {showAiCols && (
                  // Skill 与 Profile 合并为一列（上一轮 P1-2：10 列把时间列挤到 74px）：
                  // 浏览信息（skill 直跳 chip）在上，编辑信息（可切换 Profile）在下
                  <td style={{ maxWidth: 200 }}>
                    <div style={{ marginBottom: 4 }}>
                      {(t.skills || []).length > 0 ? (
                        <span className="badge-stack">
                          {(t.skills || []).map((s) => (
                            // 同域直跳 skill 管理台（nginx 下 /skills），?q= 打开即过滤出该 skill
                            <a key={s} className="badge badge-skill" style={{ color: "#9d174d", textDecoration: "none" }}
                              href={`/skills/?q=${encodeURIComponent(s)}`} target="_blank" rel="noreferrer"
                              title={`在 Skill 管理台查看 ${s}`}
                            >{s}</a>
                          ))}
                        </span>
                      ) : (
                        <span className="muted" style={{ fontSize: 12 }}>无（纯 prompt）</span>
                      )}
                    </div>
                    <ProfileCell task={t} profiles={profiles} onChanged={load} onError={setError} />
                  </td>
                )}
                <td>
                  <CronCell task={t} onChanged={load} onError={setError} />
                </td>
                <td>
                  <button
                    className="btn"
                    title={t.enabled ? "点击暂停该任务" : "点击启用该任务"}
                    onClick={() => toggleEnabled(t)}
                  >
                    {t.enabled ? "暂停" : "启用"}
                  </button>
                </td>
                <td className="time-col">
                  {t.last_run ? (
                    <>
                      <span
                        className="badge"
                        style={{ background: statusColor(t.last_run.status) }}
                        title={`${statusLabel(t.last_run.status)}：${statusHint(t.last_run.status)}\n${t.last_run.started_at || t.last_run.scheduled_at || "-"}${missed ? `\n漏执行补记：${missed}（到点没跑，不自动补跑，可手动触发）` : ""}`}
                      >
                        {statusLabel(t.last_run.status)}
                      </span>
                      <span className="muted" style={{ marginLeft: 4 }}>
                        {fmtTime(t.last_run.started_at || t.last_run.scheduled_at)}
                      </span>
                      {missed && (
                        // 漏执行改用形状编码（上一轮 P1-1：紫色与 AI 类型/中断撞色）
                        <span title={`漏执行补记：${missed}`}
                          style={{ display: "inline-block", width: 8, height: 8, marginLeft: 5,
                                   border: "2px dashed #6d28d9", borderRadius: "50%", verticalAlign: "middle" }} />
                      )}
                    </>
                  ) : <span className="muted">从未执行</span>}
                </td>
                <td className="time-col muted" title={t.next_fire_time || undefined}>
                  {t.next_fire_time ? fmtTime(t.next_fire_time) : "-"}
                </td>
                <td>
                  <span className="cell-actions">
                    {/* 请求在途时禁用，防连点双推（上一轮 P0：Alex 连点导致重复外发） */}
                    <button className="btn btn-primary" disabled={runInFlight} onClick={() => setPwdTarget(t)}>立即执行</button>
                    <Link href={`/runs?task_id=${t.id}`} className="muted" title="查看该任务的运行记录">记录</Link>
                  </span>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      </div>

      {pwdTarget && (
        <PasswordDialog
          taskName={taskDisplayName(pwdTarget.name)}
          taskGroup={pwdTarget.group}
          error={pwdError}
          onCancel={() => { setPwdTarget(null); setPwdError(""); }}
          onSubmit={manualRun}
          busy={runInFlight}
        />
      )}
      {confirmEnable && (
        <div className="dialog-backdrop" onClick={() => setConfirmEnable(null)}>
          <div className="dialog" role="dialog" aria-modal="true" aria-label={`确认启用 ${taskDisplayName(confirmEnable.name)}`}
            onClick={(e) => e.stopPropagation()}>
            <h3>启用「{taskDisplayName(confirmEnable.name)}」？</h3>
            <p className="muted">
              启用后该任务会按计划真实执行（含外发推送）。
              {(confirmEnable.targets || []).length > 0 &&
                `涉及输出：${confirmEnable.targets.map((x) => TARGET_LABELS[x]?.label ?? x).join("、")}。`}
            </p>
            <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
              <button className="btn" onClick={() => setConfirmEnable(null)}>取消</button>
              <button className="btn btn-primary" onClick={confirmEnableClick}>确认启用</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

/** cron 单元格：脏值保护——失焦不提交，出现「保存/撤销」，点保存且格式合法才提交 */
function CronCell({ task, onChanged, onError }: {
  task: TaskView;
  onChanged: () => void;
  onError: (msg: string) => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const [savedNext, setSavedNext] = useState<string | null>(null);
  const value = draft ?? task.cron;
  const dirty = draft !== null && draft.trim() !== task.cron;
  const invalid = dirty && !CRON_RE.test(value.trim());

  async function save() {
    if (draft === null) return;
    const cron = draft.trim();
    if (!CRON_RE.test(cron)) return;
    setDraft(null);
    if (cron === task.cron) return;
    try {
      // 后端返回更新后的任务视图：保存回执直接带上「下次执行」，零额外请求
      const data = await apiSend<TaskView>("PUT", `/tasks/${task.id}/schedule`, { cron });
      if (task.enabled && data.next_fire_time) setSavedNext(fmtTime(data.next_fire_time));
      onChanged();
    } catch (e) {
      onError(String(e));
      setDraft(cron);
    }
  }

  useEffect(() => {
    if (!savedNext) return;
    const t = setTimeout(() => setSavedNext(null), 4000);
    return () => clearTimeout(t);
  }, [savedNext]);

  return (
    <span style={{ whiteSpace: "nowrap" }}>
      <input
        className={`mono${invalid ? " input-invalid" : ""}`}
        value={value}
        style={{ width: 110 }}
        title="修改后需点「存」才生效"
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") save();
          if (e.key === "Escape") setDraft(null);
        }}
      />
      <span className="muted" style={{ fontSize: 11, marginLeft: 4 }}>{task.timeout_seconds}s</span>
      {dirty ? (
        <span className="dirty-actions">
          <button className="btn btn-mini save" disabled={invalid} title={invalid ? "cron 需为 5 个空格分隔字段" : "保存修改"}
            onClick={save}>存</button>
          <button className="btn btn-mini" title="放弃修改" onClick={() => setDraft(null)}>撤</button>
        </span>
      ) : savedNext && (
        // 保存回执（上一轮 P1：改完 cron 没有任何「已生效」反馈）
        <span className="muted" style={{ fontSize: 11, marginLeft: 6 }}>已保存，下次 {savedNext}</span>
      )}
    </span>
  );
}

/** Profile 单元格：下拉改动不立即生效，出现「保存/撤销」，点保存才提交 */
function ProfileCell({ task, profiles, onChanged, onError }: {
  task: TaskView;
  profiles: ProfileInfo[];
  onChanged: () => void;
  onError: (msg: string) => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const value = draft ?? task.profile ?? "";
  const dirty = draft !== null && draft !== (task.profile ?? "");

  async function save() {
    if (draft === null) return;
    // `__reset__` = 清除覆盖，回到 tasks.yaml 登记推导值
    const next = draft === "__reset__" || draft === "" ? null : draft;
    setDraft(null);
    if (next === task.profile) return;
    try {
      await apiSend("PUT", `/tasks/${task.id}/profile`, { profile: next });
      onChanged();
    } catch (e) {
      onError(String(e));
      setDraft(draft);
    }
  }

  return (
    <span style={{ whiteSpace: "nowrap" }}>
      <select
        value={value}
        style={{ width: 132 }}
        title="切换后保存即生效：执行时同时换凭证 env_file、HERMES_PROFILE 和 jobs.json 来源"
        onChange={(e) => setDraft(e.target.value)}
      >
        {!task.profile && <option value="">按登记（未知）</option>}
        {task.profile && !profiles.some((p) => p.name === task.profile) && (
          <option value={task.profile}>{task.profile}（目录外）</option>
        )}
        {profiles.map((p) => (
          <option key={p.name} value={p.name}>{p.name}</option>
        ))}
        {task.profile_source === "override" && (
          <option value="__reset__">↩ 回到登记值</option>
        )}
      </select>
      <span className="muted" style={{ fontSize: 11, marginLeft: 4 }}>
        {task.profile_source === "override" ? "已覆盖" : "登记"}
      </span>
      {dirty && (
        <span className="dirty-actions">
          <button className="btn btn-mini save" title="保存修改" onClick={save}>存</button>
          <button className="btn btn-mini" title="放弃修改" onClick={() => setDraft(null)}>撤</button>
        </span>
      )}
    </span>
  );
}

function PasswordDialog({ taskName, taskGroup, error, onCancel, onSubmit, busy }: {
  taskName: string;
  taskGroup: "script" | "ai";
  error?: string;
  onCancel: () => void;
  onSubmit: (password: string, channel: string) => void;
  busy?: boolean;
}) {
  const [pwd, setPwd] = useState("");
  const [channel, setChannel] = useState("hermes");
  const dialogRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      if (e.key === "Escape") onCancel();
      if (e.key === "Tab") {
        // focus trap：Tab 在弹窗内循环，不逃逸到背景（上一轮 Sam 红线）
        const root = dialogRef.current;
        if (!root) return;
        const focusables = root.querySelectorAll<HTMLElement>(
          "button, input, select, [tabindex]:not([tabindex='-1'])");
        if (focusables.length === 0) return;
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault(); last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault(); first.focus();
        }
      }
    };
    window.addEventListener("keydown", h);
    return () => window.removeEventListener("keydown", h);
  }, [onCancel]);
  return (
    <div className="dialog-backdrop" onClick={onCancel}>
      <div className="dialog" role="dialog" aria-modal="true" aria-label={`手动执行 ${taskName}`}
        ref={dialogRef} onClick={(e) => e.stopPropagation()}>
        <h3>手动执行「{taskName}」</h3>
        <p className="muted">该操作会真实执行任务命令，请输入管理密码确认。</p>
        {/* 52 是 hermes 的降级算力：只有 AI 任务可借公司算力，脚本任务固定本地执行 */}
        {taskGroup === "ai" && (
          <>
            <label style={{ display: "flex", alignItems: "center", gap: 6, marginBottom: 8 }}>
              执行通道
              <select value={channel} disabled={busy} onChange={(e) => setChannel(e.target.value)}>
                <option value="hermes">本地 hermes（立即跑）</option>
                <option value="worker52">推 52 队列（等 worker 领取）</option>
              </select>
            </label>
            {channel === "worker52" && (
              <p className="muted" style={{ marginTop: -4, marginBottom: 8 }}>
                直投 52 拉取队列，由 52 worker 异步领取执行；同任务已有排队 run 时会拒绝重复投递。
              </p>
            )}
          </>
        )}
        <input
          type="password" autoFocus value={pwd}
          placeholder="管理密码"
          disabled={busy}
          onChange={(e) => setPwd(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && !busy && onSubmit(pwd, channel)}
        />
        {error && <p className="error-text" role="alert">{error}</p>}
        <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
          <button className="btn" disabled={busy} onClick={onCancel}>取消</button>
          <button className="btn btn-primary" disabled={busy} onClick={() => onSubmit(pwd, channel)}>
            {busy ? "提交中…" : channel === "worker52" ? "确认投递" : "确认执行"}
          </button>
        </div>
      </div>
    </div>
  );
}
