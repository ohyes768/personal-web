/** 状态文案与配色（design §6 / §8：颜色外辅以文字，不抹平维度）。 */

import type { HealthState, RuntimeState, TlsState } from "./api";

export interface Tone {
  /** 语义色，用于 badge 背景 */
  tone: "ok" | "warn" | "bad" | "muted" | "info";
  label: string;
  /** 一句话完整语义，供徽章 title（铁律：颜色之外必须同时有文字，徽章都带 title） */
  hint: string;
}

export const RUNTIME: Record<RuntimeState, Tone> = {
  running: { tone: "ok", label: "运行中", hint: "运行中：关联组件都在跑" },
  partial: { tone: "warn", label: "部分运行", hint: "部分运行：有的组件在跑，有的没在跑" },
  stopped: { tone: "muted", label: "已停止", hint: "已停止：关联组件都没在跑" },
  missing: { tone: "bad", label: "已消失", hint: "已消失：组件在宿主机上不存在了" },
  unknown: { tone: "muted", label: "未登记组件", hint: "未登记组件：台账条目还没关联任何容器" },
};

export const HEALTH: Record<HealthState, Tone> = {
  healthy: { tone: "ok", label: "健康", hint: "健康：Docker 自带的健康检查通过" },
  unhealthy: { tone: "bad", label: "不健康", hint: "不健康：Docker 健康检查没通过" },
  starting: { tone: "warn", label: "启动中", hint: "启动中：容器在启动，还没稳定" },
  // 没配健康检查 → 这个维度对本服务不适用，显示 "—"。
  // 不要求使用者去维护它；有自我检查的组件照常显示真实状态。
  not_configured: { tone: "muted", label: "—", hint: "该组件没配健康检查，此维度不适用" },
  unknown: { tone: "muted", label: "未知", hint: "状态未知：还没拿到检查结果" },
};


export const TLS_STATE: Record<TlsState, Tone> = {
  valid: { tone: "ok", label: "有效", hint: "证书有效，签发机构受信任" },
  expiring: { tone: "warn", label: "即将到期", hint: "证书有效但即将到期，该续期了" },
  expired: { tone: "bad", label: "已过期", hint: "证书已过期，浏览器会拦截访问" },
  invalid: { tone: "bad", label: "无效", hint: "证书无效，具体原因见下方说明" },
  unknown: { tone: "muted", label: "未检查", hint: "还没跑过证书检查" },
};

/** 证书无效的原因：说清楚「为什么无效」，别只丢一个红灯让人猜。 */
export function tlsInvalidReason(reason: string | null | undefined): string {
  switch (reason) {
    case "self_signed":
      return "自签证书：没有公共机构背书，浏览器会先警告";
    case "hostname_mismatch":
      return "证书上的域名和访问的域名对不上";
    case "expired_chain":
      return "证书链已过期";
    case "untrusted_ca":
      return "签发机构不在系统信任列表里";
    case "unknown":
      return "验证没通过";
    default:
      return "";
  }
}

/**
 * 证书徽章：一个笼统的「无效」会让人以为证书坏了。
 * 自签与「不受信」是**警告**（证书能用，但客户端会拦一下），
 * 域名不符和链过期才是真的坏（红）。
 */
export function tlsTone(state: TlsState, invalidReason?: string | null): Tone {
  const base = TLS_STATE[state] ?? TLS_STATE.unknown;
  // 后端给了具体原因（如已过期证书带 hostname_mismatch）：把原因并进 title
  const reason = tlsInvalidReason(invalidReason);
  const withReason: Tone = reason ? { ...base, hint: `${base.hint}（${reason}）` } : base;
  if (state !== "invalid") return withReason;
  switch (invalidReason) {
    case "self_signed":
      return { tone: "warn", label: "自签", hint: "自签证书：没有公共机构背书，浏览器会先警告" };
    case "untrusted_ca":
      return { tone: "warn", label: "不受信任", hint: "签发机构不在系统信任列表里" };
    case "hostname_mismatch":
      return { tone: "bad", label: "域名不符", hint: "证书上的域名和访问的域名对不上" };
    case "expired_chain":
      return { tone: "bad", label: "链已过期", hint: "证书链已过期" };
    default:
      return base;
  }
}

/**
 * 证书列里「为什么这里没有证书信息」。
 *
 * 不查证书的入口（后端按 URL 判定：只有 https 才查）是**不适用**，不是异常：
 * 不给行首打异常标记，但要写清原因，别只留一个破折号让人猜。
 */
export const TLS_NOT_APPLICABLE = "该入口不做证书检查";

/** 取「不查证书」的原因：优先用后端给的原因（为什么），没有就用通用说法。 */
export function tlsNotApplicableReason(reason: string | null | undefined): string {
  const text = (reason ?? "").trim();
  return text || TLS_NOT_APPLICABLE;
}

/** 证书列可见短标签：完整原因放 title，格子里只留短词，不撑宽列。 */
export function tlsNotApplicableLabel(reason: string | null | undefined): string {
  const text = (reason ?? "").trim();
  if (/关闭|disabled/i.test(text)) return "已关闭";
  // 非 HTTPS（含后端没写原因、默认通用的情形）——这一类最常见，短词统一。
  return "非 HTTPS";
}

/** 检查失败的原文翻译成一句人话：只报告「TLS 握手失败: …」不够，要说该往哪查。 */
export function tlsErrorHint(error: string | null): string {
  if (!error) return "";
  if (/UNEXPECTED_EOF|EOF/i.test(error)) {
    return "服务可能没在监听 TLS 端口，检查反代配置";
  }
  if (/timed?\s?out|timeout/i.test(error)) {
    return "网络不可达，稍后可重试";
  }
  if (/refused/i.test(error)) {
    return "连接被拒绝，端口可能没开放";
  }
  return "";
}

/** 容器原始状态 → 徽章（discovery 页用，与服务页 RUNTIME 同一套文案：running=运行中）。 */
export const CONTAINER_STATE: Record<string, Tone> = {
  running: { tone: "ok", label: "运行中", hint: "运行中：容器正常在跑" },
  stopped: { tone: "muted", label: "已停止", hint: "已停止（exit）" },
  restarting: { tone: "warn", label: "重启中", hint: "重启中：容器在反复重启" },
  created: { tone: "muted", label: "已创建", hint: "已创建：还没启动" },
  exited: { tone: "muted", label: "已退出", hint: "已退出（一次性任务跑完或手动停止）" },
  paused: { tone: "muted", label: "已暂停", hint: "已暂停" },
  dead: { tone: "bad", label: "已死亡", hint: "已死亡：异常退出，需要人工处理" },
  missing: { tone: "bad", label: "已消失", hint: "已消失：容器从宿主机上不见了" },
};

export function containerTone(state: string): Tone {
  return CONTAINER_STATE[state] ?? { tone: "muted", label: state || "未知", hint: `状态：${state || "未知"}` };
}

/** 具体时钟时间（本地时区）：当天显示 HH:MM:SS，非当天带日期。 */
export function formatClock(value: string | null): string {
  if (!value) return "从未";
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return value;
  const now = new Date();
  const sameDay =
    parsed.getFullYear() === now.getFullYear() &&
    parsed.getMonth() === now.getMonth() &&
    parsed.getDate() === now.getDate();
  const clock = parsed.toLocaleTimeString("zh-CN", { hour12: false });
  return sameDay ? clock : `${parsed.toLocaleDateString("zh-CN")} ${clock}`;
}

export function formatRelative(value: string | null): string {
  if (!value) return "从未";
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return value;
  const diffMs = Date.now() - parsed.getTime();
  const minutes = Math.round(diffMs / 60000);
  if (minutes < 1) return "刚刚";
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} 小时前`;
  return `${Math.round(hours / 24)} 天前`;
}

export function portKindLabel(kind: string): string {
  switch (kind) {
    case "published":
      return "宿主映射";
    case "exposed":
      return "容器内部";
    case "historical":
      return "历史映射";
    case "host_network":
      return "宿主网络";
    default:
      return kind;
  }
}

/** 类型列的标签。
 *
 * 与 portText 用同一判据（host_port 是否为空）决定「宿主 / 容器内部」，
 * 保证两列永远一致：即便后端数据里 kind 与 host_port 不匹配
 * （如缓存残留、已停止容器的历史映射），标签也不会和端口文本自相矛盾。
 */
export function portKindLabelFor(
  kind: string,
  host_port: number | null | undefined,
  network_mode?: string,
): string {
  if (host_port == null) {
    return network_mode === "host" ? "宿主网络" : "容器内部";
  }
  return kind === "historical" ? "历史映射" : "宿主映射";
}

export function portText(port: {
  host_ip: string;
  host_port: number | null;
  container_port: number | null;
  protocol: string;
}): string {
  const container = port.container_port ?? "?";
  if (port.host_port === null) {
    return `${container}/${port.protocol}（仅容器内）`;
  }
  return `${port.host_ip || "0.0.0.0"}:${port.host_port} → ${container}/${port.protocol}`;
}

export function composeFileText(file: {
  raw: string;
  resolved: string | null;
  path_state: string;
}): string {
  if (file.path_state === "relative_unknown") {
    return `${file.raw}（相对路径，位置未确认）`;
  }
  return file.resolved ?? file.raw;
}

