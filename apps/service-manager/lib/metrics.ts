/** 资源列（内存 / CPU）的口径、阈值与文案。
 *
 * 规则同 lib/status.ts：阈值判定与文案集中在这里，页面里不手写状态字符串。
 *
 * 两个刻度各管一件事：
 * - **条长** = 本页同列内的相对占用（谁最重），上限取本页最大值向上取整到粗步长；
 *   绝对刻度在本机数据上不可用——CPU 全表 0~15%（占单核口径），线性条几乎全是空的。
 * - **颜色与数字** = 绝对阈值：内存看「占容器上限的百分比」（贴上限 = OOM 风险），
 *   CPU 看占单核百分比。颜色之外始终有文字（spec 铁律）。
 */

import type { MetricsSummary } from "./api";

/** 内存占容器上限的百分比：贴上限就该看了。 */
export const MEM_WARN_PERCENT = 70;
export const MEM_BAD_PERCENT = 85;
/** CPU 占单核百分比：0.3 核（4 核机上约占整机 7.5%）开始值得注意。 */
export const CPU_WARN_PERCENT = 30;
export const CPU_BAD_PERCENT = 70;

export type MeterTone = "ok" | "warn" | "bad";

export function memoryTone(percent: number | null | undefined): MeterTone | null {
  if (percent == null) return null;
  if (percent >= MEM_BAD_PERCENT) return "bad";
  if (percent >= MEM_WARN_PERCENT) return "warn";
  return "ok";
}

export function cpuTone(percent: number | null | undefined): MeterTone | null {
  if (percent == null) return null;
  if (percent >= CPU_BAD_PERCENT) return "bad";
  if (percent >= CPU_WARN_PERCENT) return "warn";
  return "ok";
}

const MB = 1024 * 1024;
const GB = 1024 * MB;

/** 内存绝对值：小于 1 GB 用 MB，更大用 GB（保留一位小数）。 */
export function formatBytes(bytes: number | null | undefined): string {
  if (bytes == null) return "—";
  if (bytes >= GB) return `${(bytes / GB).toFixed(1)} GB`;
  return `${Math.round(bytes / MB)} MB`;
}

/** 占用率文案：不到 1% 写「<1%」——「用了 11 MB 却显示 0%」是误导。 */
export function formatPercent(percent: number | null | undefined): string {
  if (percent == null) return "—";
  if (percent > 0 && percent < 1) return "<1%";
  return `${percent.toFixed(0)}%`;
}

/** 把上限取整到「好看的」刻度：步长取 1/2/2.5/5/10 × 10^k。 */
export function niceCeil(value: number, steps = 4): number {
  if (!(value > 0)) return 1;
  const rough = value / steps;
  const magnitude = 10 ** Math.floor(Math.log10(rough));
  const normalized = rough / magnitude;
  const step =
    (normalized <= 1 ? 1 : normalized <= 2 ? 2 : normalized <= 2.5 ? 2.5 : normalized <= 5 ? 5 : 10) *
    magnitude;
  return Math.ceil(value / step) * step;
}

/** 本页条形刻度上限（内存字节 / CPU 百分比各一个）。 */
export interface ResourceScale {
  memBytes: number;
  cpuPercent: number;
}

export function resourceScale(
  items: { metrics_summary: MetricsSummary | null }[],
): ResourceScale {
  let maxMem = 0;
  let maxCpu = 0;
  for (const item of items) {
    const m = item.metrics_summary;
    if (!m) continue;
    if (m.mem_p95_bytes != null && m.mem_p95_bytes > maxMem) maxMem = m.mem_p95_bytes;
    if (m.cpu_median_percent != null && m.cpu_median_percent > maxCpu) {
      maxCpu = m.cpu_median_percent;
    }
  }
  return { memBytes: niceCeil(maxMem), cpuPercent: niceCeil(maxCpu) };
}

/** 条长占上限的比例（0~1）。 */
export function barRatio(value: number | null | undefined, ceiling: number): number {
  if (value == null || !(value > 0) || !(ceiling > 0)) return 0;
  return Math.min(1, value / ceiling);
}

/** 数据新鲜度：窗口内最后一次采样距今多久（分钟）。 */
export function sampleAgeMinutes(lastSampledAt: string | null | undefined): number | null {
  if (!lastSampledAt) return null;
  const parsed = new Date(lastSampledAt);
  if (Number.isNaN(parsed.getTime())) return null;
  return Math.max(0, Math.round((Date.now() - parsed.getTime()) / 60000));
}
