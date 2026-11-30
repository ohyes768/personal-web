"use client";

/** 资源单元格：内存 / CPU 两行——细条 + 绝对数字。
 *
 * 条长 = 本页同列内的相对占用（谁最重），颜色与数字 = 绝对阈值：
 * 内存看「占容器上限的百分比」（贴上限 = OOM 风险），CPU 看占单核百分比。
 * 无数据不画条（显示「—」），零值画 2px 底线。
 */

import type { MetricsSummary } from "@/lib/api";
import {
  barRatio,
  cpuTone,
  formatBytes,
  formatPercent,
  memoryTone,
  sampleAgeMinutes,
  type MeterTone,
  type ResourceScale,
} from "@/lib/metrics";

function fillClass(tone: MeterTone | null): string {
  if (tone === "warn") return " warn";
  if (tone === "bad") return " bad";
  return "";
}

function valueClass(tone: MeterTone | null): string {
  if (tone === "warn") return " warn";
  if (tone === "bad") return " bad";
  return "";
}

export function ResourceCell({
  metrics,
  scale,
}: {
  metrics: MetricsSummary | null;
  scale: ResourceScale;
}) {  const m = metrics;
  const hasData = m && (m.mem_p95_bytes != null || m.cpu_median_percent != null);
  if (!hasData || !m) {
    return <span className="muted small">—</span>;
  }

  const age = sampleAgeMinutes(m.last_sampled_at);
  const ageNote = age == null ? "" : ` · 采样于 ${age} 分钟前`;
  const memTone = memoryTone(m.mem_p95_percent);
  const cpuToneValue = cpuTone(m.cpu_median_percent);

  const memRatio = barRatio(m.mem_p95_bytes, scale.memBytes);
  const cpuRatio = barRatio(m.cpu_median_percent, scale.cpuPercent);

  const memTitle = m.mem_p95_bytes == null
    ? ""
    : [
        `内存 P95 合计 ${formatBytes(m.mem_p95_bytes)}`,
        m.mem_p95_percent != null
          ? `最紧张容器占上限 ${m.mem_p95_percent.toFixed(1)}%${
              m.mem_limit_bytes != null ? `（上限 ${formatBytes(m.mem_limit_bytes)}）` : ""
            }`
          : "",
        ageNote,
      ]
        .filter(Boolean)
        .join(" · ");
  const cpuTitle =
    m.cpu_median_percent == null
      ? ""
      : `CPU 中位数 ${m.cpu_median_percent.toFixed(1)}%（占单核，100% = 一个核）${ageNote}`;

  return (
    <div className="metric-cell">
      <div className="metric-row">
        <span className="metric-label">内存</span>
        <span className="meter" aria-hidden="true">
          <i
            className={`meter-fill${fillClass(memTone)}`}
            style={{ width: m.mem_p95_bytes ? `${Math.max(4, memRatio * 100)}%` : "2px" }}
          />
        </span>
        <span className={`metric-value${valueClass(memTone)}`} title={memTitle}>
          {formatBytes(m.mem_p95_bytes)}
        </span>
        {m.mem_p95_percent != null ? (
          <span
            className={`metric-pct${valueClass(memTone)}`}
            title={`占容器上限 ${m.mem_p95_percent.toFixed(1)}%`}
          >
            {formatPercent(m.mem_p95_percent)}
          </span>
        ) : null}
      </div>
      <div className="metric-row">
        <span className="metric-label">CPU</span>
        <span className="meter" aria-hidden="true">
          <i
            className={`meter-fill${fillClass(cpuToneValue)}`}
            style={{ width: m.cpu_median_percent ? `${Math.max(4, cpuRatio * 100)}%` : "2px" }}
          />
        </span>
        <span className={`metric-value${valueClass(cpuToneValue)}`} title={cpuTitle}>
          {m.cpu_median_percent != null ? `${m.cpu_median_percent.toFixed(1)}%` : "—"}
        </span>
      </div>
    </div>
  );
}
