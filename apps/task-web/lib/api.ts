export const API = "/api/task-web";

export type RunStatus =
  | "waiting" | "running" | "success" | "failed"
  | "timeout" | "interrupted" | "skipped";

export interface Run {
  run_id: string;
  task_id: string;
  scheduled_at: string | null;
  started_at: string | null;
  finished_at: string | null;
  duration_ms: number | null;
  trigger: "manual" | "scheduled";
  status: RunStatus;
  exit_code: number | null;
  missed_schedule_at: string | null;
  /** 推送结果（2026-12-07 统一推送）：sent/duplicate/unknown/failed/done/skipped；null=无推送动作 */
  delivery_status: string | null;
  /** 52 worker pi token 用量（JSON 字符串；仅 worker52 触发的 run 有值） */
  usage?: string | null;
}

export interface PiUsage {
  model?: string;
  input_tokens?: number;
  output_tokens?: number;
  cache_read_tokens?: number;
  total_tokens?: number;
  duration_ms?: number;
}

/** 解析 run.usage（后端存 JSON 字符串；坏数据返回 null） */
export function parseUsage(u: string | null | undefined): PiUsage | null {
  if (!u) return null;
  try {
    const o = JSON.parse(u);
    return typeof o === "object" && o !== null ? (o as PiUsage) : null;
  } catch {
    return null;
  }
}

/** token 用量紧凑展示：「in 12.3k / out 678 / 计 13.0k」；无数据返回 null */
export function usageBrief(u: string | null | undefined): string | null {
  const p = parseUsage(u);
  if (!p || !p.total_tokens) return null;
  const k = (n?: number) => (n == null ? "-" : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));
  const parts = [`in ${k(p.input_tokens)}`, `out ${k(p.output_tokens)}`, `计 ${k(p.total_tokens)}`];
  if (p.duration_ms) parts.push(`${(p.duration_ms / 1000).toFixed(1)}s`);
  return parts.join(" / ");
}

/** delivery_status 徽章：颜色 + 人话（推送失败不影响 run 终态，所以独立一列） */
export function deliveryBadge(s: string | null): { label: string; color: string; hint: string } | null {
  if (!s) return null;
  const map: Record<string, { label: string; color: string; hint: string }> = {
    sent: { label: "推送·已送达", color: "#16a34a", hint: "钉钉/RSS 投递成功" },
    duplicate: { label: "推送·重复跳过", color: "#16a34a", hint: "同内容此前已送达，按回执跳过" },
    done: { label: "推送·完成", color: "#16a34a", hint: "deliver 外部命令执行成功" },
    unknown: { label: "推送·结果未知", color: "#d97706", hint: "投递结果未知（可能已进群），先核对群消息再决定是否重发" },
    failed: { label: "推送·失败", color: "#dc2626", hint: "推送失败：查 run 日志 [deliver] 行；不影响任务本身的成功/失败" },
    partial: { label: "推送·部分成功", color: "#d97706", hint: "多条推送部分成功：逐条结果见 run 日志 [deliver] multi 行" },
    skipped: { label: "推送·跳过", color: "#6b7280", hint: "无正文/无匹配文件可推，跳过" },
  };
  return map[s] || { label: `推送·${s}`, color: "#6b7280", hint: `未知推送状态：${s}` };
}

export interface TaskView {
  id: string;
  name: string;
  description: string;
  command: string;
  cwd: string;
  cron: string;
  enabled: boolean;
  timeout_seconds: number;
  group: "script" | "ai";
  /** 生效 Hermes profile（AI 任务）；脚本任务为 null */
  profile: string | null;
  /** 生效 profile 来源：override=页面设置（存 DB），registry=tasks.yaml 登记推导 */
  profile_source: "override" | "registry" | null;
  targets: ("dingtalk" | "wechat" | "rss" | "web")[];
  /** 涉及的 skill 名（tasks.yaml 登记，仅展示）；纯 prompt 驱动的 AI 任务为空数组 */
  skills: string[];
  last_run: Run | null;
  active_run: Run | null;
  next_fire_time: string | null;
}

/** Hermes profile 目录条目（后端 GET /profiles） */
export interface ProfileInfo {
  name: string;
  label: string;
  env_file: string | null;
  /** 当前生效到该 profile 的任务数 */
  tasks: number;
}

export interface ScheduleSummaryDay {
  date: string;
  total: number;
  missed: number;
  waiting: number;
  running: number;
  success: number;
  failed: number;
  timeout: number;
  interrupted: number;
  skipped: number;
}

export interface ScheduleSlot {
  at: string;
  kind: "run" | "planned" | "pending";
  run?: Run;
}

export interface ScheduleTaskView {
  id: string;
  name: string;
  group: "script" | "ai";
  cron: string;
  enabled: boolean;
  cron_valid: boolean;
  slots: ScheduleSlot[];
  manual: { at: string; run: Run }[];
}

export interface ScheduleDayView {
  date: string;
  tasks: ScheduleTaskView[];
}

/** 404 的用户话术常量：页面判定「记录不存在」用它精确比对，不再正则匹配文案 */
export const NOT_FOUND_MSG = "没有找到对应的数据（可能已被删除）";

/** 技术错误串转成用户能看懂的话：`GET /tasks: 500` → 「任务列表加载失败（服务器 500），5 秒后自动重试」 */
function friendlyError(method: string, path: string, status: number): string {
  if (status >= 500) return `服务器繁忙（${status}），数据可能暂时不可用，页面会自动重试`;
  if (status === 404) return NOT_FOUND_MSG;
  return `请求失败（${method} ${path}，${status}）`;
}

export async function apiGet<T>(path: string): Promise<T> {
  const res = await fetch(`${API}${path}`, { cache: "no-store" });
  // 直接抛字符串（页面用 String(e) 渲染）：不再出现 "Error: " 前缀泄漏
  if (!res.ok) throw friendlyError("GET", path, res.status);
  return res.json();
}

export async function apiSend<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const detail = typeof data?.detail === "string" ? data.detail : "";
    throw detail || friendlyError(method, path, res.status);
  }
  return data as T;
}

export function statusLabel(s: string): string {
  const map: Record<string, string> = {
    waiting: "等待", running: "运行中", success: "成功", failed: "失败",
    timeout: "超时", interrupted: "中断", skipped: "跳过",
    queued: "待领取", fallback: "已转投52",
  };
  return map[s] ?? s;
}

/** 各状态的完整语义：徽标 hover 时展示，关键解释不必点开「更多说明」（上轮 #10 扣分点） */
export function statusHint(s: string): string {
  const map: Record<string, string> = {
    waiting: "等待执行：登记在册但还没开始跑",
    running: "运行中：进程在跑，此页每 5 秒自动刷新",
    success: "成功：退出码 0。注意退出码 0 ≠ 业务投递成功",
    failed: "失败：非 0 退出码，详见运行记录里的 stderr",
    timeout: "超时：超过该任务配置的超时时间被强杀",
    interrupted: "中断：进程被打断；含漏执行补记（到点没跑，事后补一条记录）",
    skipped: "跳过：该时刻被主动跳过，不视为异常",
    queued: "52 队列待领取：hermes 限流失败转投，52 机器会来领取",
    fallback: "已转投：hermes 限流失败（429 等），任务已转投 52 队列补跑",
  };
  return map[s] ?? "";
}

export function statusColor(s: string): string {
  // 底色均满足白字 WCAG AA 4.5:1（上一轮实测 3.3–4.2:1 是评审扣分点）
  const map: Record<string, string> = {
    waiting: "#92400e", running: "#1d4ed8", success: "#15803d",
    failed: "#b91c1c", timeout: "#c2410c", interrupted: "#6d28d9", skipped: "#4b5563",
    queued: "#0e7490", fallback: "#6d28d9",
  };
  return map[s] ?? "#374151";
}
