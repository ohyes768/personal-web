// 折线图的共用几何与时间轴工具。
//
// 全览页（SecondHandOverview）与价格详情页必须画出同一套走势几何: 点均分
// 宽度、价格归一化高度、最多 N 个均匀刻度、悬停取最近点。抽到这里的唯一
// 目的是避免两处各写一份后慢慢分叉。

// 折线路径: 点均分宽度、价格归一化高度, 缺口(无价格月份)由调用方预先剔除。
export function trendPath(values: number[], width: number, height: number): string {
  if (values.length < 2) return '';
  const min = Math.min(...values);
  const max = Math.max(...values);
  const span = max - min || 1;
  return values.map((value, index) => {
    const x = (index / (values.length - 1)) * width;
    const y = height - ((value - min) / span) * height;
    return `${index === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`;
  }).join(' ');
}

// 鼠标在图上的水平比例(0~1) → 最近的数据点下标; 供悬停十字线与提示框定位。
export function nearestIndex(ratio: number, length: number): number {
  if (length <= 1) return 0;
  const clamped = Math.min(1, Math.max(0, ratio));
  return Math.round(clamped * (length - 1));
}

// X 轴刻度: 最多 maxTicks 个均匀下标(含首末), 点少时每个点都标。
export function axisTicks(length: number, maxTicks: number): number[] {
  if (length <= maxTicks) return Array.from({ length }, (_, i) => i);
  const step = (length - 1) / (maxTicks - 1);
  return Array.from({ length: maxTicks }, (_, i) => Math.round(i * step));
}

// 时间范围切换: 默认近 12 个月, 早期月份样本极少会把 y 轴撑爆。
export const TREND_RANGES = [
  { key: '12m', label: '近 1 年', months: 12 },
  { key: '36m', label: '近 3 年', months: 36 },
  { key: 'all', label: '全部', months: 0 },
] as const;
export type TrendRangeKey = typeof TREND_RANGES[number]['key'];

// 取最近 N 个月(按月份字符串排序后截尾); months=0 表示全部。
export function sliceRecentMonths<T extends { month: string }>(points: T[], months: number): T[] {
  if (months <= 0 || points.length <= months) return points;
  const sorted = [...points].sort((a, b) => a.month.localeCompare(b.month));
  return sorted.slice(sorted.length - months);
}
